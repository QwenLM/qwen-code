/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  type ConversationSearchResult,
  type DaemonTurnNavigationSnapshot,
} from '../daemon/session/turn-navigation-store';
import { ConversationSearch } from './ConversationSearch';
import type { MessageListHandle } from './MessageList';

const mocks = vi.hoisted(() => ({
  transcript: { blocks: [] as DaemonTranscriptBlock[] },
  navigation: {
    mode: 'ready',
    sessionId: 'session',
    totalTurns: 0,
    effectiveTurnCount: 0,
    indexPages: new Map(),
    provisionalTurns: [],
    historicalPages: new Map(),
    historicalRanges: [],
    locations: new Map(),
  } as DaemonTurnNavigationSnapshot,
  viewport: { revision: 0, connected: true },
  scan: vi.fn(),
  loadOrdinal: vi.fn(async () => {}),
  subscribe: () => () => {},
  t: (key: string, vars?: { index?: number; count?: number }) => {
    if (vars?.index !== undefined) return `Turn ${vars.index}`;
    if (vars?.count !== undefined) return `${vars.count} turns`;
    return key;
  },
}));
vi.mock('../hooks/useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => mocks.transcript,
}));
vi.mock('../daemon/session/DaemonSessionProvider', () => ({
  useDaemonHistoryNavigationStore: () => historyStore,
}));
vi.mock('../i18n', () => ({
  useI18n: () => ({ t: mocks.t, language: undefined }),
}));

const historyStore = {
  subscribe: mocks.subscribe,
  getSnapshot: () => mocks.navigation,
  getViewportSnapshot: () => mocks.viewport,
  scanConversation: mocks.scan,
  loadOrdinal: mocks.loadOrdinal,
};

let root: Root | undefined;
let container: HTMLDivElement;
const scrollToMessage = vi.fn(() => true);
const scrollToSearchHit = vi.fn<
  NonNullable<MessageListHandle['scrollToSearchHit']>
>(async () => true);
const scrollToTurnOrdinal = vi.fn();
const getCurrentTurnOrdinal = vi.fn<() => number | undefined>(() => undefined);
const baseProps = {
  messageListRef: {
    current: {
      scrollToMessage,
      scrollToSearchHit,
      scrollToTurnOrdinal,
      getCurrentTurnOrdinal,
    },
  },
} as unknown as ComponentProps<typeof ConversationSearch>;

function blocks(count: number): DaemonTranscriptBlock[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `message-${index}`,
    kind: index % 2 ? 'assistant' : 'user',
    text: `Message ${index}`,
    streaming: false,
    createdAt: index,
    updatedAt: index,
    clientReceivedAt: index,
  }));
}

function emptySearchResult(): ConversationSearchResult {
  return {
    hits: [],
    messageCount: 0,
    matchCount: 0,
    complete: true,
    truncated: false,
  };
}

async function render(
  extra: Partial<ComponentProps<typeof ConversationSearch>> = {},
) {
  await act(async () =>
    root!.render(<ConversationSearch {...baseProps} {...extra} />),
  );
}

async function type(query: string) {
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, query);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.transcript = { blocks: blocks(6) };
  mocks.navigation = {
    mode: 'ready',
    sessionId: 'session',
    totalTurns: 0,
    effectiveTurnCount: 0,
    indexPages: new Map(),
    provisionalTurns: [],
    historicalPages: new Map(),
    historicalRanges: [],
    locations: new Map(),
  };
  mocks.viewport = { revision: 0, connected: true };
  mocks.scan.mockReset().mockResolvedValue(emptySearchResult());
  mocks.loadOrdinal.mockReset().mockResolvedValue(undefined);
  scrollToMessage.mockClear();
  scrollToSearchHit.mockClear();
  scrollToTurnOrdinal.mockClear();
  getCurrentTurnOrdinal.mockReset().mockReturnValue(undefined);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.useRealTimers();
});

it('shows the unified search-and-outline entry at four indexed turns without a threshold probe and switches smoothly between outline and search', async () => {
  const indexPages = new Map([
    [
      0,
      {
        start: 0,
        end: 6,
        snapshot: 'snap',
        retainedBytes: 100,
        turns: Array.from({ length: 6 }, (_, ordinal) => ({
          ordinal,
          turnId: `turn-${ordinal}`,
          kind: 'prompt' as const,
          label: `Prompt ${ordinal + 1}`,
          timestamp: new Date(
            2026,
            2,
            ordinal < 3 ? 8 : 9,
            10,
            ordinal,
          ).toISOString(),
        })),
      },
    ],
  ]);
  mocks.navigation = {
    ...mocks.navigation,
    totalTurns: 6,
    effectiveTurnCount: 6,
    indexPages,
  };
  getCurrentTurnOrdinal.mockReturnValue(4);
  await render();

  // Visible even though liveCount (6) <= default threshold (10), with no probe scan.
  expect(mocks.scan).not.toHaveBeenCalled();
  const unifiedTrigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="chat.searchAndOutline"][data-turn-outline-trigger]',
  );
  expect(unifiedTrigger).not.toBeNull();

  await act(async () => unifiedTrigger!.click());
  const outline = document.querySelector('[data-turn-outline]')!;
  expect(outline).not.toBeNull();
  expect(outline.querySelectorAll('[data-outline-ordinal]')).toHaveLength(6);
  const days = outline.querySelectorAll('[aria-hidden="true"]');
  expect(days).toHaveLength(2);
  for (const ordinal of [1, 4]) {
    const option = outline.querySelector(
      `[data-outline-ordinal="${ordinal}"]`,
    )!;
    expect(option.textContent).toContain(
      days[ordinal === 4 ? 0 : 1].textContent,
    );
  }
  expect(
    outline
      .querySelector('[data-outline-ordinal="4"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');

  // Typing immediately replaces the outline with search results; clearing restores outline.
  await type('Message 2');
  expect(document.querySelector('[data-turn-outline]')).toBeNull();
  expect(document.querySelector('mark')?.textContent).toBe('Message 2');
  await type('');
  expect(document.querySelector('[data-turn-outline]')).not.toBeNull();

  // Clicking a turn jumps via scrollToTurnOrdinal and closes the dialog.
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[data-outline-ordinal="1"]')!
      .click(),
  );
  expect(scrollToTurnOrdinal).toHaveBeenCalledWith(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('supports keyboard navigation, pagination, and provisional turns in outline mode', async () => {
  const indexPages = new Map([
    [
      0,
      {
        start: 0,
        end: 30,
        snapshot: 'snap',
        retainedBytes: 100,
        turns: Array.from({ length: 30 }, (_, ordinal) => ({
          ordinal,
          turnId: `turn-${ordinal}`,
          kind: 'prompt' as const,
          label: `Prompt ${ordinal + 1}`,
        })),
      },
    ],
  ]);
  mocks.transcript = { blocks: blocks(4) };
  mocks.navigation = {
    ...mocks.navigation,
    totalTurns: 30,
    effectiveTurnCount: 31,
    indexPages,
    provisionalTurns: [
      { promptId: 'p', provisionalId: 'temp', label: 'Pending turn' },
    ],
  };
  getCurrentTurnOrdinal.mockReturnValue(2);
  await render();

  const unifiedTrigger = container.querySelector<HTMLButtonElement>(
    'button[data-turn-outline-trigger]',
  )!;
  await act(async () => unifiedTrigger.click());
  // Opens on the page containing ordinal 2 (ordinals 0..5, i.e. 1–6 / 31).
  expect(document.querySelectorAll('[data-outline-ordinal]')).toHaveLength(6);
  expect(
    document
      .querySelector('[data-outline-ordinal="2"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');

  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const press = (key: string) =>
    act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  await press('ArrowDown');
  expect(input.getAttribute('aria-activedescendant')).toBe(
    document.querySelector('[data-outline-ordinal="5"]')!.id,
  );

  // Navigate to newer page containing provisional turn 30.
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[aria-label="common.previous"]')!
      .click(),
  );
  expect(document.querySelectorAll('[data-outline-ordinal]')).toHaveLength(25);
  expect(
    document.querySelector('[data-outline-ordinal="30"]')?.textContent,
  ).toContain('Pending turn');

  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  await press('Enter');
  expect(scrollToTurnOrdinal).not.toHaveBeenCalled();
  await press('ArrowUp');
  const lastOption = document.querySelector('[data-outline-ordinal="6"]')!;
  expect(input.getAttribute('aria-activedescendant')).toBe(lastOption.id);
  await press('ArrowDown');
  const firstOption = document.querySelector<HTMLButtonElement>(
    '[data-outline-ordinal="30"]',
  )!;
  expect(input.getAttribute('aria-activedescendant')).toBe(firstOption.id);
  await press('ArrowUp');
  expect(input.getAttribute('aria-activedescendant')).toBe(lastOption.id);
  await press('ArrowDown');

  mocks.viewport = { revision: 0, connected: false };
  await render();
  expect(input.getAttribute('aria-activedescendant')).toBe(firstOption.id);
  expect(firstOption.getAttribute('aria-selected')).toBe('true');

  await press('Enter');
  expect(scrollToTurnOrdinal).toHaveBeenCalledWith(30);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('loads missing outline index pages only while open and retries on failure', async () => {
  mocks.transcript = { blocks: blocks(4) };
  mocks.navigation = {
    ...mocks.navigation,
    totalTurns: 500,
    effectiveTurnCount: 500,
    indexPages: new Map(),
  };
  getCurrentTurnOrdinal.mockReturnValue(1);
  mocks.loadOrdinal.mockRejectedValueOnce(new Error('offline'));
  await render();
  expect(mocks.loadOrdinal).not.toHaveBeenCalled();

  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('button[data-turn-outline-trigger]')!
      .click(),
  );
  expect(mocks.loadOrdinal).toHaveBeenCalledWith(0);

  const retry = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'history.retry',
  )!;
  expect(retry).toBeDefined();
  await act(async () => retry.click());
  expect(mocks.loadOrdinal).toHaveBeenCalledTimes(2);
});
