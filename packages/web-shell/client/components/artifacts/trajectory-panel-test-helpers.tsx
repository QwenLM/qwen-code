/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { TrajectoryPanel } from './TrajectoryPanel';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import type { TrajectoryLiveStore } from '../../trajectory/trajectory-live-store';
import type {
  TrajectoryPageLoader,
  TrajectoryPageResult,
} from '../../trajectory/useTrajectoryWindow';
import transcriptPage from '../../trajectory/__fixtures__/transcript-page.json' with { type: 'json' };

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** One page of a real `qwen serve` session; see the projection tests. */
export const REAL_EVENTS = transcriptPage.events as unknown as DaemonEvent[];

export const mounted: Array<{ root: Root; container: HTMLElement }> = [];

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
export const SCROLL_HEIGHT = 4000;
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

export async function render(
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

export function page(
  events: readonly DaemonEvent[],
  extra: Partial<TrajectoryPageResult> = {},
): TrajectoryPageResult {
  return { events, hasMore: false, ...extra };
}

export function userText(text: string, recordId: string): DaemonEvent {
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

export function toolCall(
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
        toolName,
      },
    },
  } as unknown as DaemonEvent;
}

export function timingFrame(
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

export const text = (element: Element | null) => element?.textContent ?? '';
export const rowsOf = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[role="row"]'));
/** The selected row's cell; a click on it opens its details. */
export const selectedRow = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(
    '[role="gridcell"][data-selected="true"]',
  )!;
/** A button by its text or accessible name, popovers included. */
export function findButton(container: HTMLElement, name: string) {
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
export const openWarnings = async (container: HTMLElement) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="trajectory-warnings"]')!
      .click(),
  );
export const openAbout = async (container: HTMLElement) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="trajectory-about"]')!
      .click(),
  );
export const metricsOf = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll('[data-testid="trajectory-row-metrics"]'),
  ).map((node) => node.textContent ?? '');
