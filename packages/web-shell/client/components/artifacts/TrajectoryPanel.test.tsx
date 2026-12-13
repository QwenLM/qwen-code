// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterAll,
  afterEach,
  onTestFinished,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { TrajectoryPanel } from './TrajectoryPanel';
import { createTrajectoryPageLoader } from '../../trajectory/transcriptPageLoader';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import {
  createTrajectoryLiveStore,
  type TrajectoryLiveStore,
} from '../../trajectory/trajectory-live-store';
import styles from './TrajectoryPanel.module.css';
import type {
  TrajectoryPageLoader,
  TrajectoryPageResult,
} from '../../trajectory/useTrajectoryWindow';
import transcriptPage from '../../trajectory/__fixtures__/transcript-page.json' with { type: 'json' };

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** One page of a real `qwen serve` session; see the projection tests. */
const REAL_EVENTS = transcriptPage.events as unknown as DaemonEvent[];

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// The virtualizer sizes its viewport from `offsetHeight`, which jsdom reports
// as zero for every element. Without a stubbed box it would mount no rows and
// every assertion about the table would pass vacuously.
const VIEWPORT_HEIGHT = 900;
const BOX_PROPS = ['offsetHeight', 'offsetWidth'] as const;
const originalBoxes = new Map<string, PropertyDescriptor | undefined>();
// jsdom performs no layout, so its own `scrollTop` is pinned at 0 and an
// offset the panel puts back would be unobservable. Backing it with real
// storage is what lets the restore be asserted at all.
const scrollTops = new WeakMap<HTMLElement, number>();
let originalScrollTop: PropertyDescriptor | undefined;
// Same reason as `scrollTop`: jsdom reports zero content height, which would
// make "opened at the bottom" and "never scrolled" the same observation.
const SCROLL_HEIGHT = 4000;
let originalScrollHeight: PropertyDescriptor | undefined;

beforeAll(() => {
  originalScrollTop = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollTop',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
  originalScrollHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollHeight',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => SCROLL_HEIGHT,
  });
  for (const prop of BOX_PROPS) {
    originalBoxes.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => (prop === 'offsetHeight' ? VIEWPORT_HEIGHT : 600),
    });
  }
});

afterAll(() => {
  if (originalScrollTop) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollTop',
      originalScrollTop,
    );
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
      'scrollTop'
    ];
  }
  if (originalScrollHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollHeight',
      originalScrollHeight,
    );
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
      'scrollHeight'
    ];
  }
  for (const [prop, descriptor] of originalBoxes) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
        prop
      ];
    }
  }
});

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.clearAllMocks();
});

async function render(
  loadPage: TrajectoryPageLoader | undefined,
  liveStore: TrajectoryLiveStore | null = null,
  historyGapRevision = 0,
  shadow = false,
): Promise<HTMLElement> {
  const container = document.createElement('div');
  const host = shadow ? document.createElement('div') : container;
  document.body.appendChild(host);
  if (shadow) host.attachShadow({ mode: 'open' }).append(container);
  const root = createRoot(container);
  mounted.push({ root, container: host });
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={liveStore}>
          <TrajectoryPanel
            loadPage={loadPage}
            historyGapRevision={historyGapRevision}
          />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  return container;
}

function page(
  events: readonly DaemonEvent[],
  extra: Partial<TrajectoryPageResult> = {},
): TrajectoryPageResult {
  return { events, hasMore: false, ...extra };
}

function userText(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      _meta: {
        qwenTranscript: {
          sourceRecordIds: [recordId],
          segmentId: `${recordId}:0`,
        },
        'qwen.session.recordId': recordId,
      },
    },
  } as unknown as DaemonEvent;
}

function toolCall(
  callId: string,
  toolName: string,
  title: string,
  recordId: string,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      title,
      status: 'completed',
      rawInput: { path: 'note.txt' },
      _meta: {
        qwenTranscript: { sourceRecordIds: [recordId] },
        'qwen.session.recordId': recordId,
        qwenToolName: toolName,
      },
    },
  } as unknown as DaemonEvent;
}

function timingFrame(
  timing: Record<string, unknown>,
  recordId?: string,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { timing, 'qwen.session.recordId': recordId },
    },
  } as unknown as DaemonEvent;
}

const text = (element: Element | null) => element?.textContent ?? '';
const rowsOf = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[role="row"]'));
/** The selected row's cell; a click on it opens its details. */
const selectedRow = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(
    '[role="gridcell"][data-selected="true"]',
  )!;
/** A button by its text or accessible name, popovers included. */
function findButton(container: HTMLElement, name: string) {
  const match = (root: ParentNode) =>
    Array.from(root.querySelectorAll('button')).find(
      (element) =>
        element.textContent === name ||
        element.getAttribute('aria-label') === name,
    );
  const found = match(container) ?? match(document.body);
  // With only a query applied, clearing the search clears every filter; the
  // full Clear filters lives in the Filter popover.
  if (!found && name === 'Clear filters')
    return findButton(container, 'Clear search');
  return found!;
}
const openWarnings = async (container: HTMLElement) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="trajectory-warnings"]')!
      .click(),
  );
const openAbout = async (container: HTMLElement) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="trajectory-about"]')!
      .click(),
  );
const metricsOf = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll('[data-testid="trajectory-row-metrics"]'),
  ).map((node) => node.textContent ?? '');

describe('execution following', () => {
  const followStatus = (container: HTMLElement) =>
    text(container.querySelector('[data-testid="trajectory-follow-status"]'));
  // The status pill returns to the latest window while paused or reading
  // history, and keeps focus through the return.
  const returnButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-follow-status"]',
    )!;
  const updatedDot = (container: HTMLElement) =>
    container.querySelector('[aria-label="New executions arrived"]');
  const event = (key: string, id: number): DaemonEvent => ({
    v: 1,
    id,
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      _meta: {
        executionLifecycle: {
          v: 1,
          kind: 'request',
          phase: 'started',
          executionId: key,
          sessionId: 's',
          promptId: 'p',
          model: key,
          startedAt: 1_000 + id,
        },
      },
    },
  });
  async function setup(shadow = false) {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: 's',
      scope: 'scope',
      epoch: 'epoch',
      events: [],
      incomplete: false,
    });
    store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
    store.ingest(owner, event('initial', 1));
    const read = vi.fn(async () => page(REAL_EVENTS));
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: read },
      's',
      'scope',
    );
    const container = await render(loader, store, 0, shadow);
    return { container, read, store, owner };
  }
  // Reading the rows is what pauses following, whatever the pill shows.
  const pause = async (container: HTMLElement) =>
    act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
        .dispatchEvent(new WheelEvent('wheel', { bubbles: true })),
    );

  it.each([false, true])(
    'refreshes even the latest window before resuming, preserving return focus (shadow=%s)',
    async (shadow) => {
      const { container, read, store, owner } = await setup(shadow);
      expect(followStatus(container)).toBe('Live');
      await act(async () => store.ingest(owner, event('new', 2)));
      expect(read).toHaveBeenCalledTimes(1);
      expect(followStatus(container)).toBe('Live');
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[data-testid="trajectory-execution-row"]',
          )!
          .click(),
      );
      expect(followStatus(container)).toBe('Paused');
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).not.toBeNull();
      let complete!: (result: TrajectoryPageResult) => void;
      read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const button = returnButton(container);
      await act(async () => {
        button.focus();
        button.click();
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(followStatus(container)).toBe('Updating…');
      expect(button.title).toBe('Pause following');
      await act(async () => complete(page(REAL_EVENTS)));
      expect(followStatus(container)).toBe('Live');
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).toBeNull();
      expect(
        container.querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
          .scrollTop,
      ).toBe(SCROLL_HEIGHT);
      expect(
        (container.getRootNode() as Document | ShadowRoot).activeElement,
      ).toBe(button);
    },
  );

  it('keeps the reading filter after failure and clears it only on successful return', async () => {
    const { container, read } = await setup();
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'model');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(followStatus(container)).toBe('Paused');
    read.mockRejectedValueOnce(new Error('offline'));
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Paused');
    expect(input.value).toBe('model');
    expect(container.textContent).toContain('offline');
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Live');
    expect(input.value).toBe('');
    expect(
      container.querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
        .scrollTop,
    ).toBe(SCROLL_HEIGHT);
  });

  it('cancels resumption when the user reads while history is loading', async () => {
    const { container, read } = await setup();
    await pause(container);
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await act(async () => returnButton(container).click());
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-executions"] [role="grid"]',
    )!;
    await act(async () =>
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      ),
    );
    await act(async () => complete(page(REAL_EVENTS)));
    expect(followStatus(container)).toBe('Paused');
  });

  it.each([
    { input: 'upward wheel', deltaY: -180, top: 420 },
    { input: 'downward wheel', deltaY: 180, top: 780 },
    { input: 'scrollbar', deltaY: undefined, top: 420 },
  ])('cancels a pending return on $input reading', async ({ deltaY, top }) => {
    const { container, read, store, owner } = await setup();
    await act(async () => {
      for (let id = 2; id <= 40; id++)
        store.ingest(owner, event(`execution-${id}`, id));
    });
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-executions"] [role="grid"]',
    )!;
    Object.defineProperty(grid, 'clientHeight', { value: 136 });
    await act(async () => {
      grid.scrollTop = 600;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(followStatus(container)).toBe('Paused');
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Updating…');
    await act(async () => store.ingest(owner, event('during-return', 41)));
    expect(grid.scrollTop).toBe(634);
    await act(async () => grid.dispatchEvent(new Event('scroll')));
    expect(followStatus(container)).toContain('Updating…');
    await act(async () => {
      if (deltaY !== undefined)
        grid.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
      grid.scrollTop = top;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(followStatus(container)).toContain('Paused');
    await act(async () => complete(page(REAL_EVENTS)));
    expect(followStatus(container)).toBe('Paused');
    expect(grid.scrollTop).toBe(top);
  });

  it.each(['wheel', 'pointerdown', 'PageUp', 'PageDown', ' '])(
    'keeps layout scrolling separate from history reading with %j',
    async (input) => {
      const { container, read } = await setup();
      const grid = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-rows"]',
      )!;
      let complete!: (result: TrajectoryPageResult) => void;
      read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      await pause(container);
      await act(async () => returnButton(container).click());
      await act(async () => {
        grid.scrollTop = 600;
        grid.dispatchEvent(new Event('scroll'));
      });
      expect(followStatus(container)).toBe('Updating…');
      await act(async () =>
        grid.dispatchEvent(
          input === 'wheel'
            ? new WheelEvent('wheel', { deltaY: -180, bubbles: true })
            : input === 'pointerdown'
              ? new MouseEvent('pointerdown', { bubbles: true })
              : new KeyboardEvent('keydown', { key: input, bubbles: true }),
        ),
      );
      expect(followStatus(container)).toBe('Paused');
      await act(async () => complete(page(REAL_EVENTS)));
      expect(followStatus(container)).toBe('Paused');
    },
  );

  it('offers Jump to latest once paused away from the tail, and returns through it', async () => {
    const { container, read } = await setup();
    const jump = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-jump-latest"]',
      );
    expect(jump()).toBeNull();
    await pause(container);
    expect(followStatus(container)).toBe('Paused');
    // Paused at the tail, it would sit under the pointer that paused.
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    await act(async () => {
      grid.scrollTop = SCROLL_HEIGHT;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(jump()).toBeNull();
    await act(async () => {
      grid.scrollTop = 0;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(jump()).not.toBeNull();
    await act(async () => jump()!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(followStatus(container)).toBe('Live');
    expect(jump()).toBeNull();
  });

  it('pauses on connection loss and does not announce replay as newly arrived execution', async () => {
    const { container, store, owner } = await setup();
    await act(async () => store.reconnect(owner));
    expect(followStatus(container)).toBe('Paused');
    await act(async () => {
      store.ingest(owner, event('replayed', 2));
      store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
    });
    expect(followStatus(container)).toBe('Paused');
    expect(container.querySelector('[data-status="running"]')).toBeNull();
    await act(async () => store.ingest(owner, event('live', 3)));
    expect(updatedDot(container)).not.toBeNull();
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Live');
  });

  it('discards an old loader return when switching sessions', async () => {
    const { container, read, store } = await setup();
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await pause(container);
    await act(async () => returnButton(container).click());
    const loader = createTrajectoryPageLoader(
      {
        getSessionTranscriptPage: async () =>
          page([userText('new session', 'new')]),
      },
      'other',
      'scope',
    );
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <TrajectoryLiveContext.Provider value={store}>
            <TrajectoryPanel loadPage={loader} />
          </TrajectoryLiveContext.Provider>
        </I18nProvider>,
      ),
    );
    await pause(container);
    await act(async () => complete(page(REAL_EVENTS)));
    expect(followStatus(container)).toBe('Paused');
    expect(container.textContent).toContain('new session');
    expect(
      container.querySelector('[data-testid="trajectory-execution-row"]'),
    ).toBeNull();
  });

  it('keeps a concurrent connection loss from resuming a completed return', async () => {
    const { container, read, store, owner } = await setup();
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await pause(container);
    await act(async () => returnButton(container).click());
    await act(async () => {
      store.reconnect(owner);
      complete(page(REAL_EVENTS));
    });
    expect(followStatus(container)).toBe('Paused');
  });

  it('drops Jump to latest when a filter replaces the rows with a placeholder', async () => {
    const { container } = await setup();
    const jump = () =>
      container.querySelector('[data-testid="trajectory-jump-latest"]');
    await pause(container);
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    await act(async () => {
      grid.scrollTop = 0;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(jump()).not.toBeNull();
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'no such record anywhere');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(jump()).toBeNull();
  });

  it('says the window changed when moving it drops the selection', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    const notice = () =>
      container.querySelector('[data-testid="trajectory-window-changed"]')!;
    expect(notice().getAttribute('role')).toBe('status');
    expect(notice().textContent).toBe('');
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(notice().textContent).toBe(
      'Window changed. Select a record to inspect it.',
    );
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    expect(notice().textContent).toBe('');
  });

  it('moves through the records from a boundary button with the arrow keys', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    const older = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-window-older"]',
      )!;
    await act(async () => older().click());
    expect(document.activeElement).toBe(older());
    await act(async () =>
      older().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(container.querySelector('[data-selected="true"]')).toBeNull();
    await act(async () =>
      older().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="trajectory-rows"]'),
    );
    expect(container.querySelector('[data-selected="true"]')).not.toBeNull();
  });

  it('returns from a historical window to the latest end without requiring live support', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(followStatus(container)).toBe('Earlier window');
    expect(container.textContent).toContain('page-7');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-follow-status"]',
        )!
        .click(),
    );
    expect(followStatus(container)).toBe('');
    expect(container.textContent).toContain('page-0');
    expect(container.textContent).not.toContain('page-7');
    expect(
      container.querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
        .scrollTop,
    ).toBe(SCROLL_HEIGHT);
  });

  it('offers the way back to latest beside a Newer that cannot move', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(
      container
        .querySelector('[data-testid="trajectory-window-newer"]')!
        .getAttribute('aria-disabled'),
    ).toBe('true');
    const back = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-window-latest"]',
    )!;
    expect(back.textContent).toBe('Back to latest');
    back.focus();
    await act(async () => back.click());
    expect(followStatus(container)).toBe('');
    expect(container.textContent).toContain('page-0');
    expect(
      container.querySelector('[data-testid="trajectory-window-latest"]'),
    ).toBeNull();
    // The button left with the history window; the records take focus.
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="trajectory-rows"]'),
    );
  });

  it('keeps the way back to latest when an earlier window cannot move', async () => {
    let expired = false;
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      if (expired)
        throw Object.assign(new Error('gone'), {
          body: { code: 'invalid_transcript_cursor' },
        });
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expired = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(followStatus(container)).toBe('Earlier window');
    // The window did not move; that is said, not only marked by the chip.
    expect(
      container.querySelector('[data-testid="trajectory-failure-alert"]'),
    ).not.toBeNull();
    await openWarnings(container);
    const back = findButton(container, 'Back to latest');
    expect(back.disabled).toBe(false);
    expired = false;
    await act(async () => back.click());
    expect(followStatus(container)).toBe('');
    expect(container.textContent).toContain('page-0');
  });
});

describe('TrajectoryPanel', () => {
  it.each([false, true])(
    'does not recover old execution focus into a different loader (shadow=%s)',
    async (shadow) => {
      const store = createTrajectoryLiveStore();
      const seed = (sessionId: string) =>
        store.begin(
          {},
          {
            sessionId,
            scope: 'scope',
            incomplete: false,
            events: [
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'agent_message_chunk',
                  _meta: {
                    executionLifecycle: {
                      v: 1,
                      kind: 'request',
                      phase: 'started',
                      executionId: 'selected',
                      sessionId,
                      promptId: 'p',
                      model: 'model',
                      startedAt: 10,
                    },
                  },
                },
              },
            ],
          },
        );
      const client = {
        getSessionTranscriptPage: async () => page(REAL_EVENTS),
      };
      seed('old');
      const container = await render(
        createTrajectoryPageLoader(client, 'old', 'scope'),
        store,
        0,
        shadow,
      );
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[data-testid="trajectory-execution-row"]',
          )!
          .click(),
      );
      const close = container.querySelector<HTMLButtonElement>(
        '[aria-label="Back to records"]',
      )!;
      close.focus();
      expect(
        (container.getRootNode() as Document | ShadowRoot).activeElement,
      ).toBe(close);
      const focus = vi.fn();
      container.addEventListener('focusin', focus);
      await act(async () => {
        seed('new');
        mounted.at(-1)!.root.render(
          <I18nProvider language="en">
            <TrajectoryLiveContext.Provider value={store}>
              <TrajectoryPanel
                loadPage={createTrajectoryPageLoader(client, 'new', 'scope')}
              />
            </TrajectoryLiveContext.Provider>
          </I18nProvider>,
        );
      });
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="trajectory-execution-row"]'),
      ).not.toBeNull();
      expect(focus).not.toHaveBeenCalled();
    },
  );

  it('discloses incomplete lifecycle details separately from page truncation', async () => {
    const store = createTrajectoryLiveStore();
    store.begin(
      {},
      { sessionId: 's', scope: 'scope', events: [], incomplete: true },
    );
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: async () => page(REAL_EVENTS) },
      's',
      'scope',
    );
    const container = await render(loader, store);
    expect(container.textContent).not.toContain('Lifecycle details may be');
    await openWarnings(container);
    expect(document.body.textContent).toContain(
      'Lifecycle details may be incomplete or outside the retained limit.',
    );
  });

  it('updates one execution through terminal state without refreshing or moving history', async () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: 's',
      scope: 'scope',
      epoch: 'epoch',
      events: [],
      incomplete: false,
    });
    store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
    const getSessionTranscriptPage = vi.fn(async () => page(REAL_EVENTS));
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage },
      's',
      'scope',
    );
    const container = await render(loader, store);
    const history = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    history.scrollTop = 240;
    act(() => history.dispatchEvent(new Event('scroll', { bubbles: true })));
    const totals = container.querySelector(
      '[data-testid="trajectory-totals"]',
    )!.textContent;
    const lifecycle = {
      v: 1,
      kind: 'request',
      phase: 'started',
      executionId: 'new',
      sessionId: 's',
      promptId: 'p',
      model: 'new-model',
      startedAt: Date.now(),
    };
    const event = (value: object, id: number): DaemonEvent => ({
      v: 1,
      id,
      type: 'session_update',
      data: {
        sessionUpdate: 'agent_message_chunk',
        _meta: { executionLifecycle: value },
      },
    });
    await act(async () => store.ingest(owner, event(lifecycle, 1)));
    let rows = container.querySelectorAll<HTMLElement>(
      '[data-testid="trajectory-execution-row"]',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dataset.status).toBe('running');
    const key = rows[0]!.dataset.executionKey;
    const historyRow = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"]',
    )!;
    await act(async () => historyRow.click());
    expect(historyRow.getAttribute('aria-selected')).toBe('true');
    await act(async () => rows[0]!.click());
    expect(historyRow.getAttribute('aria-selected')).toBe('false');
    expect(rows[0]!.getAttribute('aria-selected')).toBe('true');
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')!.textContent,
    ).toContain('new-model');
    await act(async () =>
      store.ingest(
        owner,
        event(
          {
            ...lifecycle,
            phase: 'ended',
            endedAt: lifecycle.startedAt + 50,
            durationMs: 50,
            outcome: 'success',
          },
          2,
        ),
      ),
    );
    rows = container.querySelectorAll<HTMLElement>(
      '[data-testid="trajectory-execution-row"]',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dataset.executionKey).toBe(key);
    expect(rows[0]!.dataset.status).toBe('success');
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')!.textContent,
    ).toContain('Succeeded');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Back to records"]')!
        .click(),
    );
    expect(document.activeElement).toBe(
      container.querySelector(
        '[data-testid="trajectory-executions"] [role="grid"]',
      ),
    );
    expect(getSessionTranscriptPage).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="trajectory-totals"]')!.textContent,
    ).toBe(totals);
    expect(history.scrollTop).toBe(240);
  });

  it('does not reopen details when a vanished execution returns to history', async () => {
    let present = true;
    const lifecycleEvent: DaemonEvent = {
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'agent_message_chunk',
        _meta: {
          executionLifecycle: {
            v: 1,
            kind: 'request',
            phase: 'ended',
            executionId: 'history-only',
            sessionId: 's',
            promptId: 'p',
            model: 'history-model',
            startedAt: 10,
            endedAt: 20,
            durationMs: 10,
            outcome: 'success',
          },
        },
      },
    };
    const loader = createTrajectoryPageLoader(
      {
        getSessionTranscriptPage: async () =>
          page(present ? [lifecycleEvent] : []),
      },
      's',
      'scope',
    );
    const container = await render(loader);
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-execution-row"]')!
        .click(),
    );
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).not.toBeNull();
    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    )!;
    present = false;
    await act(async () => refresh.click());
    expect(
      container.querySelector('[data-testid="trajectory-execution-row"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    refresh.focus();
    present = true;
    await act(async () => refresh.click());
    expect(
      container.querySelector('[data-testid="trajectory-execution-row"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(refresh);
  });

  it.each(
    [false, true].flatMap((shadow) =>
      (['grid', 'collapsed', 'outside'] as const).map((target) => ({
        shadow,
        target,
      })),
    ),
  )(
    'recovers focused details on execution eviction ($target, shadow=$shadow)',
    async ({ shadow, target }) => {
      const store = createTrajectoryLiveStore();
      const owner = {};
      store.begin(owner, {
        sessionId: 's',
        scope: 'scope',
        epoch: 'epoch',
        events: [],
        incomplete: false,
      });
      store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
      const event = (id: number): DaemonEvent => ({
        v: 1,
        id: id + 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          _meta: {
            executionLifecycle: {
              v: 1,
              kind: 'request',
              phase: 'ended',
              executionId: `execution-${id}`,
              sessionId: 's',
              promptId: 'p',
              model: 'model',
              startedAt: id,
              endedAt: id + 1,
              durationMs: 1,
              outcome: 'success',
            },
          },
        },
      });
      store.ingest(owner, event(0));
      const loader = createTrajectoryPageLoader(
        { getSessionTranscriptPage: async () => page(REAL_EVENTS) },
        's',
        'scope',
      );
      const container = await render(loader, store, 0, shadow);
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[data-testid="trajectory-execution-row"]',
          )!
          .click(),
      );
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-executions"] button[aria-expanded]',
      )!;
      if (target === 'collapsed') await act(async () => toggle.click());
      const details = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-detail"]',
      )!;
      const refresh = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh"]',
      )!;
      const close = details.querySelector<HTMLButtonElement>(
        '[aria-label="Back to records"]',
      )!;
      (target === 'outside' ? refresh : close).focus();
      await act(async () => {
        for (let id = 1; id <= 256; id++) store.ingest(owner, event(id));
      });
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).toBeNull();
      expect(
        (container.getRootNode() as Document | ShadowRoot).activeElement,
      ).toBe(
        target === 'outside'
          ? refresh
          : target === 'collapsed'
            ? toggle
            : container.querySelector(
                '[data-testid="trajectory-executions"] [role="grid"]',
              ),
      );
    },
  );

  it('returns focus to the recent toggle when closing details with its grid collapsed', async () => {
    const store = createTrajectoryLiveStore();
    store.begin(
      {},
      {
        sessionId: 's',
        scope: 'scope',
        incomplete: false,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                executionLifecycle: {
                  v: 1,
                  kind: 'request',
                  phase: 'started',
                  executionId: 'selected',
                  sessionId: 's',
                  promptId: 'p',
                  model: 'model',
                  startedAt: 10,
                },
              },
            },
          },
        ],
      },
    );
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: async () => page(REAL_EVENTS) },
      's',
      'scope',
    );
    const container = await render(loader, store);
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-execution-row"]')!
        .click(),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-executions"] button[aria-expanded]',
    )!;
    await act(async () => toggle.click());
    expect(
      container.querySelector(
        '[data-testid="trajectory-executions"] [role="grid"]',
      ),
    ).toBeNull();
    const close = container.querySelector<HTMLButtonElement>(
      '[aria-label="Back to records"]',
    )!;
    close.focus();
    await act(async () =>
      close.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
        }),
      ),
    );
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it('shows the matched live request lifecycle in recorded details', async () => {
    const lifecycle = {
      v: 1,
      kind: 'request',
      phase: 'ended',
      executionId: 'exec-matched',
      sessionId: 's',
      promptId: 'p',
      model: 'model',
      startedAt: 10,
      endedAt: 20,
      durationMs: 10,
      outcome: 'success',
    };
    const store = createTrajectoryLiveStore();
    store.begin(
      {},
      {
        sessionId: 's',
        scope: 'scope',
        incomplete: false,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'agent_message_chunk',
              _meta: { executionLifecycle: lifecycle },
            },
          },
        ],
      },
    );
    const loader = createTrajectoryPageLoader(
      {
        getSessionTranscriptPage: async () =>
          page([
            timingFrame(
              {
                kind: 'request',
                executionId: 'exec-matched',
                promptId: 'p',
                model: 'model',
                startedAt: 10,
                durationMs: 10,
                status: 'ok',
              },
              'record',
            ),
          ]),
      },
      's',
      'scope',
    );
    const container = await render(loader, store);
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const details = container.querySelector(
      '[data-testid="trajectory-detail"] pre',
    );
    expect(details?.textContent).toContain('"executionId": "exec-matched"');
    expect(details?.textContent).toContain('"outcome": "success"');
  });

  it('keeps the gap warning after failed refresh until a successful refresh', async () => {
    let failLatest = false;
    const loader = vi.fn(async ({ cursor }: { cursor?: string }) => {
      if (!cursor && failLatest) throw new Error('offline');
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `record-${index}`)], {
        hasMore: index < 7,
        nextCursor: String(index + 1),
      });
    });
    const container = await render(loader, null, 1);
    failLatest = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    await openWarnings(container);
    expect(document.body.textContent).toContain(
      'History may have changed while disconnected',
    );
    failLatest = false;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(loader).toHaveBeenCalledTimes(9);
    expect(
      container.querySelector('[data-testid="trajectory-warnings"]'),
    ).toBeNull();
    expect(document.body.textContent).not.toContain(
      'History may have changed while disconnected',
    );
  });

  it('opens record details and invalidates them when a refreshed window reuses the key', async () => {
    let textValue = 'first payload';
    let failRefresh = false;
    const loadPage = vi.fn(async () =>
      failRefresh
        ? page([], { replayError: 'temporary failure' })
        : page([userText(textValue, 'same-record')]),
    );
    const container = await render(loadPage);
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).not.toBeNull();
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"] pre')),
    ).toContain('first payload');

    failRefresh = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"] pre')),
    ).toContain('first payload');

    failRefresh = false;
    textValue = 'second payload';
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).toContain('The record window changed');
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).not.toContain('second payload');

    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"] pre')),
    ).toContain('second payload');
  });

  it('keeps the grid focused while side details follow row selection', async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(1200);
    onTestFinished(() => width.mockRestore());
    const container = await render(async () => page(REAL_EVENTS));
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    act(() => grid.focus());
    act(() =>
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(grid);
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).not.toContain('Select a record');
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-turn"]')!
        .click(),
    );
    const detail = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-detail"]',
    )!;
    expect(detail.dataset.presentation).toBe('side');
    expect(text(detail.querySelector('h3'))).toMatch(/^Turn \d+$/);
    expect(text(detail)).toContain('Steps');
    expect(
      container
        .querySelector('[data-testid="trajectory-records"] > div > div')
        ?.hasAttribute('inert'),
    ).toBe(false);
    await act(async () => {
      detail
        .querySelector<HTMLButtonElement>('button[aria-label="Close details"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="trajectory-detail"]')).toBe(
      null,
    );
    expect(document.activeElement).toBe(grid);
  });

  it('folds a real page into turns, requests and tools', async () => {
    const container = await render(async () => page(REAL_EVENTS));

    expect(
      text(container.querySelector('[data-testid="trajectory-totals"]')),
    ).toMatch(/^\d+ requests?\d+ tools?$/);
    expect(
      text(container.querySelector('[data-testid="trajectory-metrics"]')),
    ).toContain('10.4smodel');
    expect(
      container.querySelector('[data-testid="trajectory-failures"]'),
    ).toBeNull();
    await openAbout(container);
    expect(document.body.textContent).toContain('1 page, 1 turn.');
    expect(
      container.querySelectorAll('[data-testid="trajectory-turn"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-request"]')
        .length,
    ).toBeGreaterThan(0);
    // The real page's first round took 7.8s with a 2.4s TTFT; both come off
    // the recorded frame rather than any client clock.
    const body = container.textContent ?? '';
    expect(body).toContain('7.8s');
    expect(body).toContain('First token');
  });

  it('shows a dash where no duration was recorded', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        toolCall('call-1', 'read_file', 'ReadFile: note.txt', 'rec-2'),
      ]),
    );

    // An in-flight call, or a session older than timing frames, has no
    // duration to show — and none is invented from arrival times.
    expect(metricsOf(container)).toContain('—');
    expect(container.textContent).not.toContain('0ms');
    expect(container.textContent).not.toContain('NaN');
  });

  it('says so when the window holds no recorded timing', async () => {
    const container = await render(async () => page([userText('go', 'rec-1')]));

    // Inside the overview's fixed box: a notice of its own above the table
    // would be one more thing that moves the rows when it comes and goes.
    expect(
      text(container.querySelector('[data-testid="trajectory-overview"]')),
    ).toContain('No request or tool durations are recorded');
  });

  it('counts a tool duration as recorded timing', async () => {
    // A window can hold a timed tool call with no request frame in it, when the
    // page starts after the round's telemetry record. That is timing, so the
    // notice must stay away.
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        toolCall('call-1', 'read_file', 'Read note.txt', 'rec-2'),
        timingFrame(
          {
            kind: 'tool',
            durationMs: 120,
            callId: 'call-1',
            toolName: 'read_file',
          },
          'rec-3',
        ),
      ]),
    );

    expect(container.textContent).not.toContain(
      'No request or tool durations are recorded',
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-overview"]')),
    ).toContain('Recorded durations have no start time');
    expect(
      text(container.querySelector('[data-testid="trajectory-metrics"]')),
    ).toMatch(/^—elapsed/);
    await openAbout(container);
    expect(document.body.textContent).toContain('1 without start');
  });

  it('shows measured zero separately from unrecorded time', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          { kind: 'request', startedAt: 1_700_000_000_000, durationMs: 0 },
          'rec-2',
        ),
        toolCall('call-1', 'read_file', 'Read note.txt', 'rec-3'),
      ]),
    );
    const metrics = text(
      container.querySelector('[data-testid="trajectory-metrics"]'),
    );
    expect(metrics).toContain('0selapsed');
    expect(metrics).toContain('0sactive');
    expect(metrics).toContain('0smodel');
    await openAbout(container);
    expect(document.body.textContent).toContain('1 without duration');
  });

  it('opens drill-in details over inert records on click, and Back returns to them', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const request = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"]',
    )!;
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    const records = grid.closest(
      '[data-testid="trajectory-records"] > div',
    )!.firstElementChild!;
    expect(container.querySelector('button[aria-label="View details"]')).toBe(
      null,
    );
    await act(async () => request.click());
    expect(request.getAttribute('aria-selected')).toBe('true');
    const detail = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-detail"]',
    )!;
    expect(detail.dataset.presentation).toBe('drill-in');
    expect(records.hasAttribute('inert')).toBe(true);
    // The list stays mounted under the overlay.
    expect(grid.isConnected).toBe(true);
    expect(document.activeElement).toBe(detail.querySelector('h3'));

    await act(async () =>
      detail
        .querySelector<HTMLButtonElement>('[aria-label="Next record"]')!
        .click(),
    );
    expect(request.getAttribute('aria-selected')).toBe('false');
    expect(container.querySelector('[data-testid="trajectory-detail"]')).toBe(
      detail,
    );

    await act(async () =>
      detail
        .querySelector<HTMLButtonElement>('[aria-label="Back to records"]')!
        .click(),
    );
    expect(container.querySelector('[data-testid="trajectory-detail"]')).toBe(
      null,
    );
    expect(records.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(grid);
    expect(selectedRow(container)).not.toBe(request);
  });

  it.each(['cancelled', 'canceled'])('mutes a %s tool row', async (status) => {
    const container = await render(async () =>
      page([
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: 'cancel-call',
            title: 'Cancelled operation',
            status,
          },
        } as unknown as DaemonEvent,
      ]),
    );
    const badge = container.querySelector(
      '[data-testid="trajectory-row-tool"] .' + styles.badge,
    )!;
    expect(badge).not.toBeNull();
    expect(badge.classList.contains(styles.toneMuted)).toBe(true);
  });

  it('marks a failed request', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          { kind: 'request', durationMs: 400, status: 'error' },
          'rec-2',
        ),
      ]),
    );

    expect(container.textContent).toContain('Request failed');
    expect(
      text(container.querySelector('[data-testid="trajectory-failures"]')),
    ).toBe('1 failed');
  });

  it('filters to failures from the summary chip and back', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          { kind: 'request', durationMs: 400, status: 'error' },
          'rec-2',
        ),
        userText('again', 'rec-3'),
      ]),
    );
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-failures"]',
    )!;
    await act(async () => chip.click());
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(text(container.querySelector('[role="grid"]'))).not.toContain(
      'again',
    );
    await act(async () => chip.click());
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(text(container.querySelector('[role="grid"]'))).toContain('again');
  });

  it('says a request failed even when it names its model', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 400,
            status: 'error',
            model: 'qwen3-coder-plus',
          },
          'rec-2',
        ),
      ]),
    );

    // Which is the ordinary case: a failed round still reports its model, and
    // the red badge alone does not reach a reader who cannot see colour.
    expect(container.textContent).toContain('qwen3-coder-plus');
    expect(container.textContent).toContain('Request failed');
  });

  it('reports a page it could not read and offers a retry', async () => {
    let fail = true;
    const loadPage = vi.fn(async () =>
      fail
        ? page([], { replayError: 'Replay conversion failed for this page' })
        : page([userText('recovered', 'rec-1')]),
    );
    const container = await render(loadPage);

    const alert = container.querySelector('[role="alert"]');
    expect(text(alert)).toContain('Replay conversion failed');

    fail = false;
    await act(async () =>
      (alert!.querySelector('button') as HTMLButtonElement).click(),
    );
    expect(container.textContent).toContain('recovered');
  });

  it('renders a loading state until the first page lands', async () => {
    let release!: (value: TrajectoryPageResult) => void;
    const pending = new Promise<TrajectoryPageResult>((resolve) => {
      release = resolve;
    });
    const container = await render(async () => pending);

    expect(
      text(container.querySelector(`.${styles.placeholder}[role="status"]`)),
    ).toContain('Loading');
    await act(async () => {
      release(page([userText('done', 'rec-1')]));
    });
    expect(container.textContent).toContain('done');
  });

  it('renders an empty session without a grid', async () => {
    const container = await render(async () => page([]));

    expect(
      text(container.querySelector(`.${styles.placeholder}[role="status"]`)),
    ).toContain('No records');
    expect(container.querySelector('[role="grid"]')).toBeNull();
  });

  it('keeps an empty session empty when its refresh fails', async () => {
    let fail = false;
    const container = await render(async () => {
      if (fail) throw new Error('offline');
      return page([]);
    });
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    const placeholder = container.querySelector(`.${styles.placeholder}`);
    expect(text(placeholder)).toContain('No records');
    expect(text(placeholder)).not.toContain('Loading');
    expect(
      container.querySelector('[data-testid="trajectory-failure-alert"]'),
    ).not.toBeNull();
  });

  it('brings the top boundary back into view when Home reaches the first row', async () => {
    const container = await render(async () =>
      page(
        Array.from({ length: 60 }, (_, index) =>
          userText(`message-${index}`, `rec-${index}`),
        ),
      ),
    );
    const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
    // jsdom has no element scrolling; the virtualizer scrolls through this.
    const scrollTo = vi.fn((options: ScrollToOptions) => {
      grid.scrollTop = options.top ?? grid.scrollTop;
      grid.dispatchEvent(new Event('scroll'));
    });
    grid.scrollTo = scrollTo as unknown as typeof grid.scrollTo;
    await act(async () => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(grid.scrollTop).toBeGreaterThan(0);
    await act(async () => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      );
    });
    // Row 0 starts below the boundary row; aligning to it would hide that.
    expect(scrollTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ top: 0 }),
    );
  });

  it('waits for a loader instead of fetching without one', async () => {
    const container = await render(undefined);

    expect(container.querySelector('[role="grid"]')).toBeNull();
    expect(
      container
        .querySelector('button[aria-label="Refresh"]')!
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('moves the selection with the arrow keys', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const grid = container.querySelector('[role="grid"]') as HTMLElement;
    const press = async (key: string) => {
      await act(async () => {
        grid.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      });
    };
    const selectedIndex = () =>
      rowsOf(container).findIndex((row) =>
        Boolean(row.querySelector('[data-selected="true"]')),
      );

    // Starts at the top rather than wherever the pointer last was, so the
    // first keypress is predictable.
    await press('ArrowDown');
    expect(selectedIndex()).toBe(0);
    await press('ArrowDown');
    expect(selectedIndex()).toBe(1);
    await press('ArrowUp');
    expect(selectedIndex()).toBe(0);

    await press('End');
    expect(selectedIndex()).toBe(rowsOf(container).length - 1);
    await press('Home');
    expect(selectedIndex()).toBe(0);
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(
      1,
    );
  });

  describe('overview', () => {
    const START = 1_760_000_000_000;
    /** Two timed turns: a request with its first token, then a tool. */
    const timedTurns = () => [
      userText('first', 'rec-1'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 1000,
          ttftMs: 400,
          startedAt: START,
          status: 'ok',
          model: 'qwen3.8-max',
        },
        'rec-2',
      ),
      toolCall('call-1', 'read_file', 'ReadFile: note.txt', 'rec-3'),
      timingFrame(
        {
          kind: 'tool',
          durationMs: 250,
          startedAt: START + 1000,
          callId: 'call-1',
          toolName: 'read_file',
          toolStatus: 'success',
        },
        'rec-4',
      ),
      userText('second', 'rec-5'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 500,
          startedAt: START + 60_000,
          status: 'error',
          model: 'qwen3.8-max',
        },
        'rec-6',
      ),
    ];
    const spansIn = (container: HTMLElement) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-testid="trajectory-span"]',
        ),
      );
    const activeRow = (container: HTMLElement) => {
      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      const id = grid.getAttribute('aria-activedescendant');
      return id ? document.getElementById(id) : null;
    };

    it('sits above the table, outside the scrolled rows', async () => {
      const container = await render(async () => page(timedTurns()));
      const overview = container.querySelector(
        '[data-testid="trajectory-overview"]',
      )!;
      const scroll = container.querySelector('[role="grid"]') as HTMLElement;

      expect(scroll.contains(overview)).toBe(false);
      expect(
        overview.compareDocumentPosition(scroll) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(scroll.children).toHaveLength(1);
    });

    it('draws the timed records of a real page', async () => {
      const container = await render(async () => page(REAL_EVENTS));
      expect(spansIn(container).length).toBeGreaterThan(0);
    });

    /** Track geometry for the pointer maths; jsdom lays nothing out. */
    const PLOT_LEFT = 50;
    const PLOT_WIDTH = 400;
    const at = (fraction: number) => PLOT_LEFT + fraction * PLOT_WIDTH;
    const plotOf = (container: HTMLElement) => {
      const plot = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-plot"]',
      )!;
      plot.getBoundingClientRect = () =>
        ({
          left: PLOT_LEFT,
          width: PLOT_WIDTH,
          top: 0,
          height: 48,
          right: PLOT_LEFT + PLOT_WIDTH,
          bottom: 48,
          x: PLOT_LEFT,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      return plot;
    };
    /** jsdom has no PointerEvent; React only reads the native type. */
    const pointer = async (
      target: Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        button: 0,
      });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      await act(async () => {
        target.dispatchEvent(event);
      });
    };
    const pressSpan = async (container: HTMLElement, span: HTMLElement) => {
      const plot = plotOf(container);
      await pointer(span, 'pointerdown', at(0.5));
      await pointer(plot, 'pointerup', at(0.5));
    };
    const drag = async (container: HTMLElement, from: number, to: number) => {
      const plot = plotOf(container);
      await pointer(plot, 'pointerdown', at(from));
      await pointer(plot, 'pointermove', at(to));
      await pointer(plot, 'pointerup', at(to));
    };
    const rowCount = (container: HTMLElement) =>
      Number(
        container
          .querySelector('[role="grid"]')
          ?.getAttribute('aria-rowcount') ?? 0,
      );
    const keydown = async (container: HTMLElement, key: string) => {
      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        grid.dispatchEvent(event);
      });
      return event;
    };

    it('selects the row a clicked span stands for', async () => {
      const container = await render(async () => page(timedTurns()));
      const tool = spansIn(container).find((el) => el.dataset['lane'] === '1')!;

      await pressSpan(container, tool);

      expect(text(activeRow(container))).toContain('ReadFile: note.txt');
    });

    describe('time selection', () => {
      // The domain is 1750 ms: the first turn's request (0–1000) and tool
      // (1000–1250), then the second turn's request (1250–1750) once the
      // minute of idle between them is cut. Seven rows unfiltered: two turn
      // headers, two prompts, two requests and the tool.
      const UNFILTERED_ROWS = 7;

      it('keeps only the turns that ran in the dragged time', async () => {
        const container = await render(async () => page(timedTurns()));
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);

        // 1312–1662 ms: inside the second request only.
        await drag(container, 0.75, 0.95);

        expect(rowCount(container)).toBe(3);
        const grid = container.querySelector('[role="grid"]')!;
        expect(text(grid)).toContain('second');
        expect(text(grid)).not.toContain('first');
        expect(
          text(
            container.querySelector('[data-testid="trajectory-range-status"]'),
          ),
        ).toBe('Visible records 2 / window records 5 (including context)');
        expect(
          text(container.querySelector('[data-testid="trajectory-totals"]')),
        ).toBe('2 requests1 tool');
      });

      it('keeps a turn prompt but drops what ran outside the time', async () => {
        const container = await render(async () => page(timedTurns()));

        // 100–400 ms: the first request, not the tool after it.
        await drag(container, 100 / 1750, 400 / 1750);

        const grid = container.querySelector('[role="grid"]')!;
        expect(rowCount(container)).toBe(3);
        expect(text(grid)).toContain('first');
        expect(text(grid)).not.toContain('ReadFile');
      });

      it('restores every row from the clear button', async () => {
        const container = await render(async () => page(timedTurns()));
        await drag(container, 0.75, 0.95);

        const clear = container.querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-range-clear"]',
        )!;
        expect(clear.getAttribute('aria-label')).toBe('Clear time selection');
        await act(async () => clear.click());

        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range-clear"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="trajectory-totals"]'),
        ).not.toBeNull();
      });

      it('restores every row on Escape, and leaves Escape alone otherwise', async () => {
        const container = await render(async () => page(timedTurns()));

        expect((await keydown(container, 'Escape')).defaultPrevented).toBe(
          false,
        );

        await drag(container, 0.75, 0.95);
        expect(rowCount(container)).toBe(3);
        expect((await keydown(container, 'Escape')).defaultPrevented).toBe(
          true,
        );
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
      });

      it('drops the selection when the window is read again', async () => {
        // A fresh page each read, as the daemon hands back.
        const container = await render(async () => page(timedTurns()));
        await drag(container, 0.75, 0.95);
        expect(rowCount(container)).toBe(3);

        const refresh = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh"]',
        )!;
        await act(async () => refresh.click());

        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range"]'),
        ).toBeNull();
      });

      it('shows a span pressed outside the time by dropping the selection', async () => {
        const container = await render(async () => page(timedTurns()));
        await drag(container, 0.75, 0.95);
        const tool = spansIn(container).find(
          (el) => el.dataset['lane'] === '1',
        )!;
        expect(tool.dataset['dimmed']).toBe('true');

        await pressSpan(container, tool);

        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(text(activeRow(container))).toContain('ReadFile: note.txt');
      });
    });

    describe('real time', () => {
      // On a real-time axis the same two turns span 60 500 ms: the first
      // turn's request and tool fill 0–1250, then nothing until the second
      // request at 60 000.
      const UNFILTERED_ROWS = 7;
      const switchMode = async (container: HTMLElement) => {
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-mode-clock"]',
        )!;
        await act(async () => toggle.click());
        return toggle;
      };
      const axisFrom = (container: HTMLElement) =>
        container.querySelector('[data-testid="trajectory-overview-from"]')!
          .textContent;

      it('switches the axis to clock time and keeps every row', async () => {
        const container = await render(async () => page(timedTurns()));
        expect(axisFrom(container)).toBe('0');

        const toggle = await switchMode(container);

        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(axisFrom(container)).toMatch(/^\d{2}:\d{2}:\d{2}$/);
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        // The second request now starts most of the way along the track.
        const second = spansIn(container).find(
          (el) => el.dataset['lane'] === '0' && el.dataset['error'] === 'true',
        )!;
        expect(second.style.getPropertyValue('--left')).toBe('99.17355372%');
      });

      it('says so when a stretch of idle time has nothing in it', async () => {
        const container = await render(async () => page(timedTurns()));
        await switchMode(container);

        // 6050–30 250 ms: inside the idle minute.
        await drag(container, 0.1, 0.5);

        const empty = container.querySelector(
          '[data-testid="trajectory-range-empty"]',
        )!;
        expect(text(empty)).toContain(
          'No request or tool ran in the selected time.',
        );
        expect(container.querySelector('[role="grid"]')).toBeNull();
        expect(
          text(
            container.querySelector('[data-testid="trajectory-range-status"]'),
          ),
        ).toBe('Visible records 0 / window records 5 (including context)');
        // Said once: the header's count is the live region, the message is not.
        expect(empty.getAttribute('role')).toBeNull();
        expect(empty.closest('[role="status"]')).toBeNull();

        await act(async () =>
          empty.querySelector<HTMLButtonElement>('button')!.click(),
        );
        expect(
          container.querySelector('[data-testid="trajectory-range-empty"]'),
        ).toBeNull();
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
      });

      it('drops a selection made on the other axis', async () => {
        const container = await render(async () => page(timedTurns()));
        // 1312–1662 ms of active time: the second request alone.
        await drag(container, 0.75, 0.95);
        expect(rowCount(container)).toBe(3);

        await switchMode(container);

        // The same numbers on the real-time axis fall in the idle minute.
        // Kept, they would empty the table; dropped, it is whole again.
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="trajectory-range-status"]'),
        ).toBeNull();
      });

      it('cuts idle time out again when switched back', async () => {
        const container = await render(async () => page(timedTurns()));
        await switchMode(container);
        await drag(container, 0.1, 0.5);
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-mode-active"]',
        )!;
        await act(async () => toggle.click());

        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(axisFrom(container)).toBe('0');
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range-empty"]'),
        ).toBeNull();
      });
    });

    it('lights the span of the row the keyboard selected', async () => {
      const container = await render(async () => page(timedTurns()));
      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      const press = async (key: string) => {
        await act(async () => {
          grid.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true }),
          );
        });
      };

      // Turn header, prompt, then the first request.
      await press('ArrowDown');
      await press('ArrowDown');
      await press('ArrowDown');

      const current = spansIn(container).filter(
        (el) => el.dataset['current'] === 'true',
      );
      expect(current).toHaveLength(1);
      expect(current[0]!.dataset['lane']).toBe('0');
      expect(current[0]!.dataset['ttft']).toBe('true');
    });

    it('names a span the way its row reads, with the failure in words', async () => {
      const container = await render(async () => page(timedTurns()));
      const [first, , failed] = spansIn(container);

      expect(first!.title).toContain('qwen3.8-max · ');
      expect(first!.title).toContain('1.0s · First token 400ms');
      expect(failed!.dataset['error']).toBe('true');
      expect(failed!.title).toContain('qwen3.8-max · Request failed');
      expect(failed!.title).toContain('500ms');
    });
  });

  it('names a subagent whose spawning call is outside the window', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 5600,
            status: 'ok',
            subagentId: 'general-purpose-call_09f25abe46e242ad951ba028',
            promptId: 's#general-purpose-call_09f25abe46e242ad951ba028#0',
          },
          'rec-2',
        ),
      ]),
    );

    // Forty characters of hex in the name column tells a reader nothing; the
    // trailing call id is recognisable as an id, so only the type is shown.
    expect(container.textContent).toContain('general-purpose');
    expect(container.textContent).not.toContain('call_09f25abe');
  });

  it('shows a subagent id whole when its tail is not a call id', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 900,
            status: 'ok',
            subagentId: 'memory-extractor',
            promptId: 's#memory-extractor#0',
          },
          'rec-2',
        ),
      ]),
    );

    expect(container.textContent).toContain('memory-extractor');
  });

  it('names a partial page instead of quoting the flag', async () => {
    const container = await render(async () =>
      page([], { partial: true as const }),
    );

    const alert = container.querySelector('[role="alert"]');
    // Its own sentence, not the one written for a restored right-panel tab:
    // what failed here is a transcript read, and saying otherwise tells the
    // reader their saved panel content is gone when it is not.
    expect(text(alert)).toContain('Part of this transcript could not be read');
    expect(text(alert)).not.toContain('Saved panel content');
    expect(container.textContent).not.toContain(': partial');
  });

  it('keeps the grid the only tab stop, so a click cannot outrank the selection', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const grid = container.querySelector('[role="grid"]') as HTMLElement;

    // Nothing inside the grid takes focus of its own. A focusable row would
    // let DOM focus and the selection point at different rows, and would be a
    // second tab stop inside a list that can run to hundreds of them.
    expect(
      container.querySelector('button[data-testid="trajectory-turn"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll(
        '[role="grid"] button:not([tabindex="-1"]), [role="grid"] a',
      ),
    ).toHaveLength(0);
    expect(grid.getAttribute('tabindex')).toBe('0');

    // A click opens the row's details, which take focus; leaving them hands
    // focus back to the grid, so the arrow keys keep working afterwards.
    const rows = () =>
      Array.from(
        container.querySelectorAll('[data-testid^="trajectory-row-"]'),
      ) as HTMLElement[];
    const clicked = rows()[1]!;
    await act(async () => clicked.click());
    expect(document.activeElement?.tagName).toBe('H3');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Back to records"]')!
        .click(),
    );
    expect(document.activeElement).toBe(grid);
    // The row the assistive technology is told about is the row under the
    // pointer, so focus and the selection cannot name different rows.
    expect(grid.getAttribute('aria-activedescendant')).toBe(
      clicked.closest('[role="row"]')!.id,
    );
  });

  it('opens on the newest turn rather than the oldest', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const scroll = container.querySelector('[role="grid"]') as HTMLElement;

    // The newest turn is the one the reader just watched run, so the tail is
    // what the panel has to be showing when it appears.
    expect(scroll.scrollTop).toBe(SCROLL_HEIGHT);
  });

  it('puts the reader back where they were when the box is resized', async () => {
    const callbacks = new Set<ResizeObserverCallback>();
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        callbacks.add(this.callback);
      }
      unobserve() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    } as unknown as typeof ResizeObserver;
    try {
      const container = await render(async () => page(REAL_EVENTS));
      const scroll = container.querySelector('[role="grid"]') as HTMLElement;
      await act(async () => {
        scroll.scrollTop = 400;
        scroll.dispatchEvent(new Event('scroll'));
      });

      // Hiding the box — which is what the right panel's fullscreen toggle
      // does on its way through — zeroes the offset without a scroll event,
      // leaving the virtualizer rendering rows for an offset nobody is at.
      scroll.scrollTop = 0;
      await act(async () => {
        for (const callback of callbacks) {
          callback([], undefined as unknown as ResizeObserver);
        }
      });

      expect(scroll.scrollTop).toBe(400);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('shows what an other-kind row actually says', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'shell_output',
            stream: 'stdout',
            content: { type: 'text', text: 'build finished in 4s' },
            _meta: { 'qwen.session.recordId': 'rec-2' },
          },
        } as unknown as DaemonEvent,
      ]),
    );

    // A lowercase discriminator in the gutter with an empty label beside it
    // tells the reader nothing the row itself could have said.
    expect(container.textContent).toContain('build finished in 4s');
    expect(container.textContent).not.toContain('shell_output');
  });

  it('explains a missing history cursor in the row above the records', async () => {
    const container = await render(async () =>
      page(REAL_EVENTS, { hasMore: true }),
    );
    const scroll = container.querySelector('[role="grid"]') as HTMLElement;
    const notice = container.querySelector(
      '[data-testid="trajectory-older-failed"]',
    );

    expect(text(notice)).toContain('page cursor did not advance');
    // It scrolls with the records, in the virtualizer's leading padding, so
    // the first record starts one row down instead of under it.
    expect(scroll.contains(notice)).toBe(true);
    expect(scroll.children).toHaveLength(1);
    expect(
      container.querySelector<HTMLElement>('[role="row"]')!.style.transform,
    ).toBe('translateY(34px)');
  });

  it('says nothing about older history when the page is the whole session', async () => {
    const container = await render(async () => page(REAL_EVENTS));

    expect(
      container.querySelector('[data-testid="trajectory-truncated"]'),
    ).toBeNull();
    // The row is still there: it holds its height so a refresh that changes
    // what it says cannot move the records under it.
    const bar = container.querySelector('[data-testid="trajectory-older-bar"]');
    expect(text(bar)).toBe('Start of session');
  });

  describe('walking back through pages', () => {
    const prompts = (label: string, count: number) =>
      Array.from({ length: count }, (_unused, index) =>
        userText(`${label} prompt ${index + 1}`, `rec-${label}-${index + 1}`),
      );

    it('folds every page it walked back through into one table', async () => {
      const loadPage: TrajectoryPageLoader = vi.fn(async ({ cursor }) =>
        cursor === 'c1'
          ? page(prompts('older', 2))
          : page(prompts('newer', 3), { hasMore: true, nextCursor: 'c1' }),
      );
      const container = await render(loadPage);
      await act(async () => {});

      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      // Five prompts, each a turn header and a user row.
      expect(grid.getAttribute('aria-rowcount')).toBe('10');
      await openAbout(container);
      expect(document.body.textContent).toContain('2 pages, 5 turns.');
      expect(
        container.querySelector('[data-testid="trajectory-truncated"]'),
      ).toBeNull();
    });

    it('counts the pages read while it walks back', async () => {
      let releaseOlder!: (value: TrajectoryPageResult) => void;
      const older = new Promise<TrajectoryPageResult>((resolve) => {
        releaseOlder = resolve;
      });
      const container = await render(async ({ cursor }) =>
        cursor
          ? older
          : page(prompts('newer', 1), { hasMore: true, nextCursor: 'c1' }),
      );
      await act(async () => {});

      expect(container.querySelector('[role="grid"]')).toBeNull();
      expect(
        text(container.querySelector(`.${styles.placeholder}[role="status"]`)),
      ).toContain('1 page so far');

      await act(async () => {
        releaseOlder(page(prompts('older', 1)));
      });
      expect(
        (container.querySelector('[role="grid"]') as HTMLElement).getAttribute(
          'aria-rowcount',
        ),
      ).toBe('4');
    });

    it('draws the newer pages and offers a retry when an older one fails', async () => {
      let olderFails = true;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (!cursor) {
          return page(prompts('newer', 2), { hasMore: true, nextCursor: 'c1' });
        }
        if (olderFails) throw new Error('socket hang up');
        return page(prompts('older', 1));
      });
      const container = await render(loadPage);
      await act(async () => {});

      const grid = () =>
        container.querySelector('[role="grid"]') as HTMLElement;
      expect(grid().getAttribute('aria-rowcount')).toBe('4');
      const failed = container.querySelector(
        '[data-testid="trajectory-older-failed"]',
      );
      expect(text(failed)).toBe(
        'Earlier records could not be read: socket hang up',
      );
      // The newest page read fine, so nothing is raised as an alert.
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(grid().children).toHaveLength(1);
      expect(grid().contains(failed)).toBe(true);

      olderFails = false;
      const retry = container.querySelector(
        '[data-testid="trajectory-older-retry"]',
      ) as HTMLButtonElement;
      expect(retry.disabled).toBe(false);
      await act(async () => {
        retry.click();
      });
      await act(async () => {});

      expect(grid().getAttribute('aria-rowcount')).toBe('6');
      expect(
        container.querySelector('[data-testid="trajectory-older-failed"]'),
      ).toBeNull();
    });

    it('names an older page read only in part without quoting the flag', async () => {
      const container = await render(async ({ cursor }) =>
        cursor
          ? page(prompts('older', 1), { partial: true as const })
          : page(prompts('newer', 1), { hasMore: true, nextCursor: 'c1' }),
      );
      await act(async () => {});

      expect(
        text(
          container.querySelector('[data-testid="trajectory-older-failed"]'),
        ),
      ).toBe(
        'Earlier records could only be read in part, so they are left out.',
      );
    });

    it('does not start a second walk while one is under way', async () => {
      let releaseOlder: ((value: TrajectoryPageResult) => void) | undefined;
      let reads = 0;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        reads += 1;
        if (cursor && reads === 2) throw new Error('down');
        if (!cursor) {
          return page(prompts('newer', 1), { hasMore: true, nextCursor: 'c1' });
        }
        return new Promise<TrajectoryPageResult>((resolve) => {
          releaseOlder = resolve;
        });
      });
      const container = await render(loadPage);
      await act(async () => {});
      const retry = () =>
        container.querySelector(
          '[data-testid="trajectory-older-retry"]',
        ) as HTMLButtonElement;

      await act(async () => {
        retry().click();
      });
      const during = loadPage.mock.calls.length;
      expect(retry().getAttribute('aria-disabled')).toBe('true');
      await act(async () => {
        retry().click();
      });
      expect(loadPage.mock.calls.length).toBe(during);

      await act(async () => {
        releaseOlder?.(page(prompts('newer', 1)));
      });
    });
  });

  it('numbers rows by their place in the whole table, not in the DOM', async () => {
    // Forty prompts fold to forty turns of a header and a user row each: more
    // rows than the viewport mounts, so the count and the indexes have to come
    // from the table rather than from what happens to be rendered.
    const prompts = Array.from({ length: 40 }, (_unused, index) =>
      userText(`prompt ${index + 1}`, `rec-${index + 1}`),
    );
    const container = await render(async () => page(prompts));
    const grid = container.querySelector('[role="grid"]') as HTMLElement;
    const rendered = rowsOf(container);

    expect(Number(grid.getAttribute('aria-rowcount'))).toBe(80);
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(80);
    const indexes = rendered.map((row) =>
      Number(row.getAttribute('aria-rowindex')),
    );
    expect(indexes[0]).toBeGreaterThanOrEqual(1);
    expect(indexes.at(-1)).toBeLessThanOrEqual(80);
    expect(indexes).toEqual(
      indexes.map((_value, offset) => indexes[0]! + offset),
    );
  });
});

describe('collapsible trajectory', () => {
  const events = () => [
    userText('Inspect a file', 'fold-user'),
    timingFrame(
      {
        kind: 'request',
        durationMs: 1000,
        startedAt: 1760000000000,
        model: 'fold-model',
        status: 'ok',
      },
      'fold-request',
    ),
    toolCall('fold-call', 'read_file', 'Keep this detail', 'fold-tool'),
  ];
  const requestRow = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"]',
    )!;
  const fold = (container: HTMLElement) =>
    requestRow(container).querySelector<HTMLButtonElement>('button')!;
  const grid = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[role="grid"]')!;

  it('leaves the top boundary in view when folding at the top', async () => {
    const container = await render(async () => page(events()));
    grid(container).scrollTop = 0;
    await act(async () => fold(container).click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    expect(grid(container).scrollTop).toBe(0);
    grid(container).scrollTop = 34 + 10;
    await act(async () => fold(container).click());
    expect(grid(container).scrollTop).toBe(34 + 10);
  });

  it('folds without replacing the selected record or inspector, then reveals it', async () => {
    const container = await render(async () => page(events()));
    const totals = text(
      container.querySelector('[data-testid="trajectory-totals"]'),
    );
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const inspector = () =>
      container.querySelector('[data-testid="trajectory-detail"]')!;
    expect(text(inspector())).toContain('Keep this detail');
    await act(async () => fold(container).click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector('[data-testid="trajectory-row-tool"]'),
    ).toBeNull();
    expect(text(inspector())).toContain(
      'The group containing this record is collapsed.',
    );
    expect(text(inspector())).not.toContain('not in the selected time');
    expect(grid(container).getAttribute('aria-activedescendant')).toBe(
      requestRow(container).closest('[role="row"]')!.id,
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-totals"]')),
    ).toBe(totals);
    await act(async () =>
      Array.from(inspector().querySelectorAll('button'))
        .find((button) => button.textContent === 'Expand and locate')!
        .click(),
    );
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      ),
    ).not.toBeNull();
    expect(text(inspector())).not.toContain('is collapsed');
  });

  it('uses the visible ancestor for Enter and visible rows for navigation', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => fold(container).click());
    await act(async () =>
      grid(container).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).toContain('fold-model');
    await act(async () =>
      grid(container).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      ),
    );
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    await act(async () =>
      grid(container).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      ),
    ).not.toBeNull();
  });

  it('keeps row navigation after a fold button takes focus from a click', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    const button = fold(container);
    button.focus();
    await act(async () =>
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      ),
    );
    expect(requestRow(container).dataset.selected).toBe('true');
  });

  it('retains stable request folds across failed and successful refreshes', async () => {
    let fail = false;
    const container = await render(async () =>
      fail ? page([], { replayError: 'offline' }) : page(events()),
    );
    await act(async () => fold(container).click());
    const refresh = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
    fail = true;
    await act(async () => refresh());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    fail = false;
    await act(async () => refresh());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
  });

  it('retains stable turn folds when older turns enter the refreshed window', async () => {
    let older = false;
    const container = await render(async () =>
      page([
        ...(older ? [userText('Older prompt', 'older-user')] : []),
        ...events(),
      ]),
    );
    const turnButton = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-testid="trajectory-turn"]',
        ),
      )
        .find((row) => row.textContent?.includes('Inspect a file'))!
        .querySelector<HTMLButtonElement>('button')!;
    await act(async () => turnButton().click());
    expect(turnButton().getAttribute('aria-expanded')).toBe('false');
    older = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(turnButton().getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('Older prompt');
    expect(
      container.querySelector('[data-testid="trajectory-row-tool"]'),
    ).toBeNull();
  });

  it.each(['request', 'turn'])(
    'resets a reused positional %s fold after refresh',
    async (group) => {
      let newer = false;
      const container = await render(async () =>
        page([
          timingFrame({
            kind: 'request',
            durationMs: 1000,
            model: newer ? 'New model' : 'Old model',
          }),
          toolCall(
            newer ? 'new-call' : 'old-call',
            'read_file',
            newer ? 'New tool' : 'Old tool',
            newer ? 'new-tool' : 'old-tool',
          ),
        ]),
      );
      const button =
        group === 'request'
          ? fold(container)
          : container.querySelector<HTMLButtonElement>(
              '[data-testid="trajectory-turn"] button',
            )!;
      await act(async () => button.click());
      expect(
        container.querySelector('[data-testid="trajectory-row-tool"]'),
      ).toBeNull();
      newer = true;
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
          .click(),
      );
      expect(container.textContent).toContain('New model');
      expect(container.textContent).toContain('New tool');
      expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    },
  );

  it('drops removed groups and does not restore their folds when they return', async () => {
    let present = true;
    const container = await render(async () =>
      page(present ? events() : [userText('Inspect a file', 'fold-user')]),
    );
    await act(async () => fold(container).click());
    const refresh = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
    present = false;
    await act(async () => refresh());
    expect(
      container.querySelector('[data-testid="trajectory-row-request"]'),
    ).toBeNull();
    present = true;
    await act(async () => refresh());
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
  });

  it('resets stable folds when the session loader changes', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <TrajectoryPanel loadPage={async () => page(events())} />
        </I18nProvider>,
      ),
    );
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
  });
});

describe('trajectory diagnostic filters', () => {
  const events = () => [
    userText('Check configuration', 'search-user'),
    timingFrame(
      {
        kind: 'request',
        durationMs: 1000,
        startedAt: 1760000000000,
        model: 'qwen-search',
        status: 'ok',
      },
      'search-request',
    ),
    toolCall('search-call', 'read_file', 'Unique needle', 'search-tool'),
    toolCall('other-call', 'run_shell', 'Another operation', 'other-tool'),
  ];
  const inputOf = (container: HTMLElement) =>
    container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const typeQuery = async (container: HTMLElement, value: string) => {
    const input = inputOf(container);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const button = findButton;
  const fold = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-row-request"] button',
    )!;

  it('does not report results or navigate when no diagnostic filter is applied', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    const filters = container.querySelector('[data-trajectory-filters]')!;
    expect(filters.textContent).not.toContain('match');
    expect(button(container, 'Next')).toBeUndefined();
    expect(button(container, 'Previous')).toBeUndefined();
    const input = inputOf(container);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    await typeQuery(container, 'needle');
    await act(async () => button(container, 'Clear filters').click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    expect(filters.textContent).not.toContain('Result');
  });

  it('does not offer folding when a matching request has no visible descendants', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    await typeQuery(container, 'qwen-search');
    const request = container.querySelector(
      '[data-testid="trajectory-row-request"]',
    )!;
    expect(request.textContent).not.toContain('0 records collapsed');
    expect(request.querySelector('button')).toBeNull();
    await act(async () => button(container, 'Clear filters').click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
  });

  it.each(['ArrowLeft', 'ArrowRight'])(
    'ignores %s on a matching request without visible descendants',
    async (key) => {
      const container = await render(async () => page(events()));
      const initiallyCollapsed = key === 'ArrowRight';
      if (initiallyCollapsed) await act(async () => fold(container).click());
      await typeQuery(container, 'qwen-search');
      const request = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-row-request"]',
      )!;
      expect(request.querySelector('button')).toBeNull();
      await act(async () => request.click());
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      await act(async () =>
        container.querySelector('[role="grid"]')!.dispatchEvent(event),
      );
      expect(event.defaultPrevented).toBe(false);
      await act(async () => button(container, 'Clear filters').click());
      expect(fold(container).getAttribute('aria-expanded')).toBe(
        String(!initiallyCollapsed),
      );
    },
  );

  it('drops temporary folds when the query changes directly', async () => {
    const container = await render(async () => page(events()));
    await typeQuery(container, 'needle');
    await act(async () => fold(container).click());
    await typeQuery(container, 'Unique');
    expect(
      container.querySelector('[data-testid="trajectory-range-status"]')
        ?.textContent,
    ).toContain('including context');
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
    await act(async () => button(container, 'Clear filters').click());
    expect(
      container.querySelector('[data-testid="trajectory-range-status"]'),
    ).toBeNull();
  });

  it('clears filters from the inspector notice and retains the selected tool', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    await typeQuery(container, 'qwen-search');
    const inspector = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-detail"]',
    )!;
    expect(inspector.textContent).toContain('Unique needle');
    await act(async () => button(inspector, 'Clear filters').click());
    expect(inputOf(container).value).toBe('');
    expect(inspector.textContent).toContain('Unique needle');
    expect(inspector.textContent).not.toContain('does not match');
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      )?.textContent,
    ).toContain('Unique needle');
  });

  it('wraps two direct matches and retains manual folds in the same query', async () => {
    const container = await render(async () =>
      page([
        ...events(),
        userText('Second turn', 'search-user-2'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 500,
            model: 'qwen-second',
            status: 'ok',
          },
          'search-request-2',
        ),
        toolCall(
          'search-call-2',
          'read_file',
          'Second needle',
          'search-tool-2',
        ),
      ]),
    );
    await typeQuery(container, 'needle');
    await act(async () => button(container, 'Next').click());
    expect(container.textContent).toContain('1 of 2');
    await act(async () => fold(container).click());
    await act(async () => button(container, 'Next').click());
    expect(container.textContent).toContain('2 of 2');
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    await act(async () => button(container, 'Next').click());
    expect(container.textContent).toContain('1 of 2');
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    await act(async () => button(container, 'Previous').click());
    expect(container.textContent).toContain('2 of 2');
  });

  it('marks search coverage inside the search field when refresh crosses the body budget', async () => {
    let large = false;
    const container = await render(async () =>
      page([
        userText(large ? 'x'.repeat(8193) : 'short', 'coverage-user'),
        ...events(),
      ]),
    );
    const filters = container.querySelector('[data-trajectory-filters]')!;
    const coverage = () =>
      filters.querySelector('[aria-label*="excluded from search"]');
    expect(coverage()).toBeNull();
    large = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(coverage()?.getAttribute('aria-label')).toContain(
      'excluded from search (1 record)',
    );
  });

  it('keeps request context, restores base folding and does not resurrect temporary overrides', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(0);
    await typeQuery(container, 'needle');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
    expect(
      container
        .querySelector('[data-testid="trajectory-row-request"]')
        ?.getAttribute('data-context'),
    ).toBe('true');
    expect(container.textContent).toContain('1 match');
    await act(async () => fold(container).click());
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(0);
    expect(container.textContent).toContain('1 match');
    await act(async () => button(container, 'Clear filters').click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    await typeQuery(container, 'needle');
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
  });

  it('keeps hidden inspector identity and copy content, then reveals from overview', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const inspector = () =>
      container.querySelector('[data-testid="trajectory-detail"]')!;
    await typeQuery(container, 'qwen-search');
    expect(inspector().textContent).toContain('Unique needle');
    expect(inspector().textContent).toContain(
      'This record does not match the current filters.',
    );
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(0);
    const span = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-span"][data-row-key="req:search-request"]',
    )!;
    expect(span).not.toBeNull();
    // The request is itself a match, so selecting it preserves the query.
    await act(async () => {
      span.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }),
      );
      span.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 0 }),
      );
    });
    expect(inputOf(container).value).toBe('qwen-search');
    await act(async () => button(container, 'Clear filters').click());
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(2);
  });

  it('navigates only direct matches, retains input focus and expands temporarily folded hits', async () => {
    const container = await render(async () => page(events()));
    await typeQuery(container, 'needle');
    await act(async () => fold(container).click());
    const input = inputOf(container);
    input.focus();
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(input);
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      )?.textContent,
    ).toContain('Unique needle');
    expect(
      container
        .querySelector('[data-testid="trajectory-row-request"]')
        ?.getAttribute('data-selected'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    expect(container.textContent).toContain('1 of 1');
    await typeQuery(container, 'no such text');
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(button(container, 'Next').disabled).toBe(true);
  });

  it('still offers to clear a filter that matches nothing after a refresh fails', async () => {
    let fail = false;
    const container = await render(async () =>
      fail ? page([], { replayError: 'offline' }) : page(events()),
    );
    await typeQuery(container, 'no such record');
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-failure-alert"]'),
    ).not.toBeNull();
  });

  it('preserves filters across refresh and clears them immediately on loader change', async () => {
    let fail = false;
    const container = await render(async () =>
      fail ? page([], { replayError: 'offline' }) : page(events()),
    );
    await typeQuery(container, 'needle');
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(inputOf(container).value).toBe('needle');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
    fail = false;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(inputOf(container).value).toBe('needle');
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <TrajectoryPanel loadPage={async () => page(events())} />
        </I18nProvider>,
      ),
    );
    expect(inputOf(container).value).toBe('');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(2);
  });
});

it('reveals a request when its independent filter and time contexts have an empty intersection', async () => {
  const container = await render(async () =>
    page([
      userText('Inspect', 'intersection-user'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 1000,
          startedAt: 1760000000000,
          model: 'intersection-model',
          status: 'ok',
        },
        'intersection-request',
      ),
      toolCall(
        'intersection-call',
        'read_file',
        'intersection-needle',
        'intersection-tool',
      ),
      timingFrame(
        {
          kind: 'tool',
          durationMs: 1000,
          startedAt: 1760000002000,
          callId: 'intersection-call',
          toolName: 'read_file',
          toolStatus: 'success',
        },
        'intersection-timing',
      ),
    ]),
  );
  await act(async () =>
    container
      .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
      .click(),
  );
  await act(async () => selectedRow(container).click());
  const input = container.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'intersection-needle');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const plot = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-plot"]',
  )!;
  const rect = vi
    .spyOn(plot, 'getBoundingClientRect')
    .mockReturnValue({ left: 0, right: 1000, width: 1000 } as DOMRect);
  await act(async () => {
    plot.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }),
    );
    plot.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, clientX: 400 }),
    );
    plot.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 400 }),
    );
  });
  expect(
    container.querySelector('[data-testid="trajectory-filter-empty"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-trajectory-filters]')?.textContent,
  ).toContain('0 matches');
  expect(findButton(container, 'Next').disabled).toBe(true);
  const inspector = container.querySelector(
    '[data-testid="trajectory-detail"]',
  )!;
  expect(inspector.textContent).toContain('does not match the current filters');
  expect(inspector.textContent).not.toContain('outside the selected time');
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'intersection');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(
    container.querySelector('[data-trajectory-filters] [role="status"]')
      ?.textContent,
  ).toBe('1 of 1');
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'intersection-needle');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const span = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-span"][data-row-key="req:intersection-request"]',
  )!;
  await act(async () => {
    span.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }),
    );
    span.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 100 }),
    );
  });
  expect(input.value).toBe('');
  expect(
    container.querySelector(
      '[data-testid="trajectory-row-request"][data-selected="true"]',
    ),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-testid="trajectory-range-status"]'),
  ).not.toBeNull();
  rect.mockRestore();
});

it('retains filters when overview reveals a context request hidden only by a collapsed turn', async () => {
  const container = await render(async () =>
    page([
      userText('Inspect', 'context-user'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 1000,
          startedAt: 1760000000000,
          model: 'context-model',
          status: 'ok',
        },
        'context-request',
      ),
      toolCall(
        'context-call',
        'Only child matches',
        'Only child matches',
        'context-tool',
      ),
    ]),
  );
  const input = container.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Only child matches');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-turn"] button',
      )!
      .click(),
  );
  expect(
    container.querySelector('[data-testid="trajectory-row-request"]'),
  ).toBeNull();
  const span = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-span"][data-row-key="req:context-request"]',
  )!;
  await act(async () => {
    span.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }),
    );
    span.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 0 }),
    );
  });
  expect(input.value).toBe('Only child matches');
  expect(
    container.querySelector(
      '[data-testid="trajectory-row-request"][data-selected="true"]',
    ),
  ).not.toBeNull();
});

it.each([false, true])(
  'retries the failed cursor when the initial prefix has no visible rows (filtered=%s)',
  async (filtered) => {
    let olderFails = true;
    const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
      if (!cursor) {
        return page(filtered ? REAL_EVENTS : [], {
          hasMore: true,
          nextCursor: 'c1',
        });
      }
      if (olderFails) throw new Error('socket hang up');
      return page([userText('Recovered older row', 'recovered-row')]);
    });
    const container = await render(loadPage);
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (filtered) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'no-such-trajectory-text');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    expect(container.querySelector('[role="grid"]')).toBeNull();
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-older-retry"]',
    )!;
    expect(retry).not.toBeNull();
    expect(retry.getAttribute('aria-disabled')).toBe('false');
    olderFails = false;
    await act(async () => retry.click());
    expect(loadPage.mock.calls.map(([request]) => request.cursor)).toEqual([
      undefined,
      'c1',
      'c1',
    ]);
    expect(
      container.querySelector('[data-testid="trajectory-older-retry"]'),
    ).toBeNull();
    if (filtered) expect(input!.value).toBe('no-such-trajectory-text');
    else expect(container.querySelector('[role="grid"]')).not.toBeNull();
  },
);

it('refreshRevision re-reads the window when idle and defers while loading', async () => {
  const loadPage = vi.fn(async () => page([userText('same-record', 'rec-1')]));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const view = (revision: number | undefined) => (
    <I18nProvider language="en">
      <TrajectoryLiveContext.Provider value={null}>
        <TrajectoryPanel loadPage={loadPage} refreshRevision={revision} />
      </TrajectoryLiveContext.Provider>
    </I18nProvider>
  );
  await act(async () => {
    root.render(view(undefined));
  });
  await act(async () => {});
  const baseline = loadPage.mock.calls.length;
  expect(baseline).toBeGreaterThan(0);
  await act(async () => {
    root.render(view(1));
  });
  await act(async () => {});
  expect(loadPage.mock.calls.length).toBeGreaterThan(baseline);
});

it('renders turn header and detail steps as not recorded without request records', async () => {
  const loadPage = vi.fn(async () =>
    page([
      userText('Read note.txt', 'rec-1'),
      toolCall('call-1', 'read_file', 'Read note.txt', 'rec-2'),
    ]),
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={null}>
          <TrajectoryPanel
            loadPage={loadPage}
            requestRecordsAvailable={false}
          />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  await act(async () => {});
  const header = container.querySelector('[class*="turnHeader"]');
  expect(header?.textContent).toContain('—');
  expect(header?.textContent).not.toContain('0 requests');
  await act(async () => {
    (header as HTMLElement).click();
  });
  await act(async () => {});
  expect(container.textContent).toContain('Steps—');
  expect(container.textContent).not.toContain('Steps0');
});
