/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, useState, type ComponentProps, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import {
  createReplyQuote,
  expandPromptWithReplyQuotes,
} from '../../utils/reply-quote';
import type { MessageListHandle } from '../MessageList';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import {
  MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES,
  MANAGED_CONVERSATION_SEARCH_PAGE_LIMIT,
  ManagedConversationSearch,
} from './ManagedConversationSearch';
import {
  extractManagedOutlineLabel,
  MANAGED_TURN_OUTLINE_PAGE_SIZE,
} from './ManagedTurnOutlineList';
import { managedEventsToMessages } from './managed-session-messages';

let root: Root | undefined;
let container: HTMLDivElement;

const scrollToMessage = vi.fn<MessageListHandle['scrollToMessage']>(() => true);
const scrollToBottom = vi.fn<MessageListHandle['scrollToBottom']>();
const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>();
const stableProvider: Pick<ManagedAgentProvider, 'getTranscript'> = {
  getTranscript,
};

function makeMessageListRef(): RefObject<MessageListHandle | null> {
  return { current: { scrollToMessage, scrollToBottom } };
}

function userMessage(id: string, content: string, timestamp?: number): Message {
  return {
    id,
    role: 'user',
    content,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function assistantMessage(
  id: string,
  content: string,
  timestamp?: number,
): Message {
  return {
    id,
    role: 'assistant',
    content,
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}

function acceptedEvent(
  sessionId: string,
  turnId: string,
  id: number,
  text: string,
  at = id * 1000,
): ManagedAgentSessionEvent {
  return {
    id,
    at,
    type: 'accepted',
    sessionId,
    turnId,
    data: { prompt: [{ type: 'text', text }] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { resolve, reject, promise };
}

function baseProps(): ComponentProps<typeof ManagedConversationSearch> {
  return {
    active: true,
    sessionId: 'session-1',
    provider: stableProvider,
    clientId: 'client-1',
    messages: [],
    truncatedLabel: '[truncated]',
    messageListRef: makeMessageListRef(),
  };
}

async function renderSearch(
  overrides: Partial<ComponentProps<typeof ManagedConversationSearch>> = {},
) {
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <ManagedConversationSearch {...baseProps()} {...overrides} />
      </I18nProvider>,
    );
  });
}

function getTrigger(): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    'button[data-managed-conversation-search-trigger]',
  );
}

async function openDialog() {
  const trigger = getTrigger();
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.focus();
    trigger!.click();
  });
}

function getSearchInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(
    '[data-conversation-search] input[type="search"]',
  );
}

async function setQuery(value: string) {
  const input = getSearchInput();
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pressKey(key: string, extra: KeyboardEventInit = {}) {
  const input = getSearchInput()!;
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, ...extra }),
    );
  });
}

async function flushOutlineScan() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

function getOutlineList(): HTMLOListElement | null {
  return document.querySelector<HTMLOListElement>('[data-turn-outline]');
}

function getOutlineOptions(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-outline] [role="option"]',
    ),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0));
  scrollToMessage.mockReset().mockReturnValue(true);
  scrollToBottom.mockReset();
  getTranscript.mockReset().mockResolvedValue({
    events: [],
    lastEventId: 0,
  });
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

it('renders turn outline on empty query with reverse order, date groups, label fallbacks, and direct jump', async () => {
  const crossYear = new Date(2025, 11, 20, 9, 15).getTime();
  const sameYear = new Date(2026, 2, 8, 11, 30).getTime();
  const yesterday = new Date(2026, 5, 14, 16, 45).getTime();
  const today = new Date(2026, 5, 15, 10, 5).getTime();

  await renderSearch({
    messages: [
      userMessage('u-1', '  Cross-year   first line\nSecond line', crossYear),
      assistantMessage('a-1', 'Assistant reply should not appear', crossYear),
      userMessage('u-2', '\n\t  \nSame-year prompt', sameYear),
      userMessage('u-3', '   \n\t  ', yesterday),
      userMessage('u-4', 'Today latest prompt', today),
    ],
  });

  const trigger = getTrigger()!;
  expect(trigger.hasAttribute('data-turn-outline-trigger')).toBe(true);
  expect(trigger.getAttribute('aria-label')).toBe('Search & outline');

  await openDialog();
  const input = getSearchInput()!;
  const outline = getOutlineList()!;
  expect(outline).not.toBeNull();
  expect(outline.getAttribute('role')).toBe('listbox');
  expect(outline.getAttribute('aria-label')).toBe('Conversation outline');
  expect(input.getAttribute('aria-controls')).toBe(outline.id);
  expect(input.getAttribute('placeholder')).toContain('pick a turn below');

  const options = getOutlineOptions();
  expect(options).toHaveLength(4);
  expect(
    options.map((opt) => opt.getAttribute('data-outline-ordinal')),
  ).toEqual(['3', '2', '1', '0']);
  expect(options.map((opt) => opt.id)).toEqual([
    `${outline.id}-outline-3`,
    `${outline.id}-outline-2`,
    `${outline.id}-outline-1`,
    `${outline.id}-outline-0`,
  ]);
  expect(options[0]!.textContent).toContain('Today latest prompt');
  expect(options[1]!.textContent).toContain('Turn 3');
  expect(options[2]!.textContent).toContain('Same-year prompt');
  expect(options[3]!.textContent).toContain('Cross-year first line');
  expect(options[3]!.textContent).not.toContain('Second line');

  const dayHeadings = Array.from(
    outline.querySelectorAll('[aria-hidden="true"]'),
  ).map((node) => node.textContent);
  expect(dayHeadings).toHaveLength(4);
  expect(dayHeadings[0]).toBe('Today');
  expect(dayHeadings[1]).toBe('Yesterday');
  expect(dayHeadings[2]).not.toContain('2026');
  expect(dayHeadings[3]).toContain('2025');

  // Verify Unicode-safe truncation helper for very long single lines.
  const longEmoji = '🚀'.repeat(170);
  const compacted = extractManagedOutlineLabel(longEmoji);
  expect(Array.from(compacted)).toHaveLength(160);
  expect(compacted.endsWith('…')).toBe(true);

  const quote = createReplyQuote({ messageId: 'a1', text: 'Hi' })!;
  expect(
    extractManagedOutlineLabel(expandPromptWithReplyQuotes([quote], 'Why?')),
  ).toBe('Why?');

  await act(async () => {
    options[2]!.click();
  });
  expect(scrollToMessage).toHaveBeenCalledTimes(1);
  expect(scrollToMessage).toHaveBeenCalledWith('u-2');
  expect(getSearchInput()).toBeNull();

  // Reopening marks the recently located turn with aria-current="location".
  await openDialog();
  expect(
    document
      .querySelector('[data-outline-ordinal="1"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');
  expect(
    document
      .querySelector('[data-outline-ordinal="3"]')
      ?.getAttribute('aria-current'),
  ).toBeNull();

  // When scrollToMessage returns false on a loaded turn, dialog stays open and reports locate error.
  scrollToMessage.mockReturnValueOnce(false);
  await act(async () => {
    getOutlineOptions()[0]!.click();
  });
  expect(getSearchInput()).not.toBeNull();
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]')
      ?.textContent,
  ).toContain('could not be located');
  expect(
    document
      .querySelector('[data-outline-ordinal="1"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');
});

it('groups day headings by local calendar date rather than UTC date', async () => {
  const previousTz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  try {
    vi.setSystemTime(new Date(2026, 5, 15, 9, 0, 0));
    const localBoundary = new Date(2026, 5, 15, 0, 30).getTime();
    expect(new Date(localBoundary).toISOString()).toBe(
      '2026-06-14T16:30:00.000Z',
    );

    await renderSearch({
      sessionId: 'session-tz',
      messages: [userMessage('u-tz', 'After local midnight', localBoundary)],
    });
    await openDialog();

    const headings = Array.from(
      getOutlineList()!.querySelectorAll('[aria-hidden="true"]'),
    ).map((node) => node.textContent);
    expect(headings).toEqual(['Today']);
  } finally {
    if (previousTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousTz;
    }
  }
});

it('paginates outlines above 25 turns and supports keyboard navigation and scrollIntoView', async () => {
  const scrollIntoView = vi.fn();
  const descriptor = Object.getOwnPropertyDescriptor(
    Element.prototype,
    'scrollIntoView',
  );
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: scrollIntoView,
  });

  try {
    const total = MANAGED_TURN_OUTLINE_PAGE_SIZE + 5;
    const messages = Array.from({ length: total }, (_, index) =>
      userMessage(`u-${index}`, `Prompt ${index + 1}`),
    );
    await renderSearch({ messages });
    await openDialog();

    const dialog = document.querySelector('[data-conversation-search]')!;
    expect(dialog.textContent).toContain('6–30 / 30');
    expect(getOutlineOptions()).toHaveLength(MANAGED_TURN_OUTLINE_PAGE_SIZE);
    expect(getOutlineOptions()[0]!.getAttribute('data-outline-ordinal')).toBe(
      '29',
    );
    expect(
      getOutlineOptions().at(-1)!.getAttribute('data-outline-ordinal'),
    ).toBe('5');

    const prevButton = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="previous"]',
    )!;
    const nextButton = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="next"]',
    )!;
    expect(prevButton.disabled).toBe(true);
    expect(nextButton.disabled).toBe(false);
    expect(prevButton.className).toContain('pointer-coarse:min-h-11');
    expect(nextButton.className).toContain('pointer-coarse:min-w-11');

    const input = getSearchInput()!;
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    await pressKey('Enter');
    expect(scrollToMessage).not.toHaveBeenCalled();

    // IME composing must be ignored.
    await pressKey('ArrowDown', { keyCode: 229 });
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    // ArrowUp wraps to bottom of current page; ArrowDown wraps back to top.
    await pressKey('ArrowUp');
    const page0Last = getOutlineOptions().at(-1)!;
    expect(input.getAttribute('aria-activedescendant')).toBe(page0Last.id);
    expect(page0Last.getAttribute('aria-selected')).toBe('true');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    await pressKey('ArrowDown');
    const page0First = getOutlineOptions()[0]!;
    expect(input.getAttribute('aria-activedescendant')).toBe(page0First.id);
    expect(page0First.getAttribute('aria-selected')).toBe('true');

    // Switch to older page (ordinals 4..0 -> 1–5 / 30).
    await act(async () => {
      nextButton.click();
    });
    expect(dialog.textContent).toContain('1–5 / 30');
    expect(getOutlineOptions()).toHaveLength(5);
    expect(prevButton.disabled).toBe(false);
    expect(nextButton.disabled).toBe(true);
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    await pressKey('ArrowDown');
    await pressKey('ArrowDown');
    const selectedOnPage1 = getOutlineOptions()[1]!;
    expect(selectedOnPage1.getAttribute('data-outline-ordinal')).toBe('3');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      selectedOnPage1.id,
    );

    await pressKey('Enter');
    expect(scrollToMessage).toHaveBeenCalledWith('u-3');
    expect(getSearchInput()).toBeNull();

    // Reopening jumps straight to page 1 containing u-3 with location marker.
    await openDialog();
    expect(
      document.querySelector('[data-conversation-search]')?.textContent,
    ).toContain('1–5 / 30');
    expect(
      document
        .querySelector('[data-outline-ordinal="3"]')
        ?.getAttribute('aria-current'),
    ).toBe('location');
  } finally {
    if (descriptor) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor);
    } else {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  }
});

it('renders loaded turns immediately, merges older pages without stealing focus or selection, and caches by scope', async () => {
  const page1 = deferred<ManagedAgentSessionTranscript>();
  const page2 = deferred<ManagedAgentSessionTranscript>();
  getTranscript.mockImplementation((_sessionId, opts) => {
    if (opts.before === 'cursor-1') return page1.promise;
    if (opts.before === 'cursor-2') return page2.promise;
    return Promise.resolve({ events: [], lastEventId: 0 });
  });

  const loadedMessages = managedEventsToMessages(
    [
      acceptedEvent('session-1', 't3', 30, 'Third turn'),
      acceptedEvent('session-1', 't4', 40, 'Fourth turn'),
    ],
    '[truncated]',
  );

  await renderSearch({
    messages: loadedMessages,
    olderCursor: 'cursor-1',
    loadingOlder: true,
  });
  await openDialog();

  // Immediately renders loaded turns before getTranscript resolves.
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Fourth turn'),
    expect.stringContaining('Third turn'),
  ]);
  const input = getSearchInput()!;
  expect(document.activeElement).toBe(input);

  // User selects the newest loaded turn while older history is still pending.
  await pressKey('ArrowDown');
  expect(getOutlineOptions()[0]!.getAttribute('aria-selected')).toBe('true');

  // Host-owned older loading suppresses a duplicate background scan.
  await flushOutlineScan();
  expect(getTranscript).not.toHaveBeenCalled();

  await renderSearch({
    messages: loadedMessages,
    olderCursor: 'cursor-1',
    loadingOlder: false,
  });
  await flushOutlineScan();
  expect(getTranscript).toHaveBeenCalledWith(
    'session-1',
    expect.objectContaining({
      clientId: 'client-1',
      before: 'cursor-1',
      limit: MANAGED_CONVERSATION_SEARCH_PAGE_LIMIT,
    }),
  );

  // Page 1 overlaps with t3 (must be deduplicated with live message taking precedence) and leads to page 2.
  await act(async () => {
    page1.resolve({
      events: [
        acceptedEvent('session-1', 't2', 20, 'Second turn'),
        acceptedEvent('session-1', 't3', 30, 'Stale third turn snapshot'),
      ],
      olderCursor: 'cursor-2',
      lastEventId: 30,
      history: 'items',
    });
  });
  await act(async () => {
    page2.resolve({
      events: [acceptedEvent('session-1', 't1', 10, 'First turn')],
      olderCursor: undefined,
      lastEventId: 10,
      history: 'items',
    });
  });

  const mergedOptions = getOutlineOptions();
  expect(mergedOptions).toHaveLength(4);
  expect(
    mergedOptions.map((el) => el.getAttribute('data-outline-ordinal')),
  ).toEqual(['3', '2', '1', '0']);
  expect(mergedOptions.map((el) => el.textContent)).toEqual([
    expect.stringContaining('Fourth turn'),
    expect.stringContaining('Third turn'),
    expect.stringContaining('Second turn'),
    expect.stringContaining('First turn'),
  ]);
  // Focus and keyboard selection stayed on Fourth turn despite ordinal shift.
  expect(document.activeElement).toBe(input);
  expect(mergedOptions[0]!.getAttribute('aria-selected')).toBe('true');
  expect(input.getAttribute('aria-activedescendant')).toBe(
    mergedOptions[0]!.id,
  );
  expect(getTranscript).toHaveBeenCalledTimes(2);

  // Typing switches to search; clearing restores cached outline with 0 new fetches.
  await setQuery('Fourth');
  expect(getOutlineList()).toBeNull();
  expect(document.querySelector('mark')?.textContent).toBe('Fourth');

  await setQuery('');
  await flushOutlineScan();
  expect(getOutlineOptions()).toHaveLength(4);
  expect(getTranscript).toHaveBeenCalledTimes(2);
  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
});

it('locates unloaded historical outline turns via sequential loadOlder and reports locate failure', async () => {
  const page1Events = [acceptedEvent('session-1', 't2', 20, 'Middle turn')];
  const page2Events = [acceptedEvent('session-1', 't1', 10, 'Oldest turn')];
  const initialMessages = managedEventsToMessages(
    [acceptedEvent('session-1', 't3', 30, 'Newest turn')],
    '[truncated]',
  );
  const page1Messages = managedEventsToMessages(page1Events, '[truncated]');
  const page2Messages = managedEventsToMessages(page2Events, '[truncated]');

  getTranscript.mockImplementation(async (_id, opts) => {
    if (opts.before === 'cursor-1') {
      return { events: page1Events, olderCursor: 'cursor-2', lastEventId: 20 };
    }
    if (opts.before === 'cursor-2') {
      return { events: page2Events, olderCursor: undefined, lastEventId: 10 };
    }
    return { events: [], lastEventId: 0 };
  });

  const loadOlderCalls: string[] = [];
  const pendingLoad1 = deferred<void>();
  const pendingLoad2 = deferred<void>();
  const messageListRef = makeMessageListRef();

  function StatefulHost() {
    const [messages, setMessages] = useState<Message[]>(initialMessages);
    const [olderCursor, setOlderCursor] = useState<string | undefined>(
      'cursor-1',
    );
    const [loadingOlder, setLoadingOlder] = useState(false);

    const loadOlder = async () => {
      if (!olderCursor || loadingOlder) return;
      const cursor = olderCursor;
      loadOlderCalls.push(cursor);
      setLoadingOlder(true);
      try {
        if (cursor === 'cursor-1') {
          await pendingLoad1.promise;
          setMessages((prev) => [...page1Messages, ...prev]);
          setOlderCursor('cursor-2');
        } else if (cursor === 'cursor-2') {
          await pendingLoad2.promise;
          setMessages((prev) => [...page2Messages, ...prev]);
          setOlderCursor(undefined);
        }
      } finally {
        setLoadingOlder(false);
      }
    };

    return (
      <I18nProvider language="en">
        <ManagedConversationSearch
          active
          sessionId="session-1"
          provider={stableProvider}
          clientId="client-1"
          messages={messages}
          olderCursor={olderCursor}
          loadingOlder={loadingOlder}
          loadOlder={loadOlder}
          truncatedLabel="[truncated]"
          messageListRef={messageListRef}
        />
      </I18nProvider>
    );
  }

  await act(async () => {
    root!.render(<StatefulHost />);
  });
  await openDialog();
  await flushOutlineScan();

  expect(getOutlineOptions()).toHaveLength(3);
  expect(getTranscript).toHaveBeenCalledTimes(2);

  await act(async () => {
    getOutlineOptions()[2]!.click();
  });
  expect(loadOlderCalls).toEqual(['cursor-1']);
  expect(getOutlineOptions()[2]!.disabled).toBe(true);
  expect(scrollToMessage).not.toHaveBeenCalled();

  await act(async () => {
    pendingLoad1.resolve();
  });
  await flushOutlineScan();
  expect(loadOlderCalls).toEqual(['cursor-1', 'cursor-2']);
  expect(getOutlineOptions()).toHaveLength(3);
  expect(getTranscript).toHaveBeenCalledTimes(2);

  await act(async () => {
    pendingLoad2.resolve();
  });
  expect(scrollToMessage).toHaveBeenCalledWith('managed:session-1:t1:10');
  expect(getSearchInput()).toBeNull();
  expect(getTranscript).toHaveBeenCalledTimes(2);

  // Reopening marks the turn located through the pending loadOlder path.
  await openDialog();
  expect(getOutlineOptions()).toHaveLength(3);
  expect(
    document
      .querySelector('[data-outline-ordinal="0"]')
      ?.getAttribute('aria-current'),
  ).toBe('location');
  expect(
    document.querySelector('[data-outline-ordinal="0"]')?.textContent,
  ).toContain('Oldest turn');
  await act(async () => {
    getSearchInput()!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  // Locate failure shows chat.searchLocateFailed and re-enables outline options.
  const failingLoadOlder = vi.fn(async () => {
    throw new Error('load failed');
  });
  getTranscript.mockReset().mockResolvedValue({
    events: [acceptedEvent('session-fail', 't1', 10, 'Unreachable turn')],
    olderCursor: undefined,
    lastEventId: 10,
  });
  await renderSearch({
    sessionId: 'session-fail',
    messages: [userMessage('live-1', 'Live turn')],
    olderCursor: 'cursor-fail',
    loadOlder: failingLoadOlder,
  });
  await openDialog();
  await flushOutlineScan();

  const failOptions = getOutlineOptions();
  expect(failOptions).toHaveLength(2);
  await act(async () => {
    failOptions[1]!.click();
  });
  expect(failingLoadOlder).toHaveBeenCalledTimes(1);
  expect(getOutlineOptions()[1]!.disabled).toBe(false);
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]')
      ?.textContent,
  ).toContain('could not be located');
});

it('keeps loaded turns on scan failure with non-destructive retry, and bounds page cap and cursor loops', async () => {
  getTranscript
    .mockResolvedValueOnce({
      events: [acceptedEvent('session-1', 't2', 20, 'Recovered page 1')],
      olderCursor: 'cursor-2',
      lastEventId: 20,
    })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      events: [acceptedEvent('session-1', 't2', 20, 'Recovered page 1')],
      olderCursor: 'cursor-2',
      lastEventId: 20,
    })
    .mockResolvedValueOnce({
      events: [acceptedEvent('session-1', 't1', 10, 'Recovered page 2')],
      olderCursor: undefined,
      lastEventId: 10,
    });

  await renderSearch({
    messages: [userMessage('live-3', 'Loaded turn')],
    olderCursor: 'cursor-1',
  });
  await openDialog();
  await flushOutlineScan();

  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Loaded turn'),
    expect.stringContaining('Recovered page 1'),
  ]);
  const retryButton = document.querySelector<HTMLButtonElement>(
    '[data-conversation-search] [role="alert"] button',
  )!;
  expect(retryButton.textContent).toBe('Retry');

  await act(async () => {
    retryButton.click();
  });
  await flushOutlineScan();

  expect(
    document.querySelector('[data-conversation-search] [role="alert"]'),
  ).toBeNull();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Loaded turn'),
    expect.stringContaining('Recovered page 1'),
    expect.stringContaining('Recovered page 2'),
  ]);

  // Repeated cursor stops after 1 call; page cap stops after 20 calls.
  getTranscript.mockReset().mockResolvedValue({
    events: [acceptedEvent('session-loop', 't-loop', 5, 'Loop turn')],
    olderCursor: 'cursor-loop',
    lastEventId: 5,
  });
  await renderSearch({
    sessionId: 'session-loop',
    messages: [userMessage('live-loop', 'Live loop')],
    olderCursor: 'cursor-loop',
  });
  await openDialog();
  await flushOutlineScan();
  expect(getTranscript).toHaveBeenCalledTimes(1);
  expect(
    document.querySelector('[data-managed-outline-partial]'),
  ).not.toBeNull();

  let pageCount = 0;
  getTranscript.mockReset().mockImplementation(async (_id, opts) => {
    pageCount += 1;
    return {
      events: [
        acceptedEvent(
          'session-cap',
          `t-${pageCount}`,
          1000 - pageCount,
          `Historical ${pageCount}`,
        ),
      ],
      olderCursor: `${opts.before}-next-${pageCount}`,
      lastEventId: 1000 - pageCount,
    };
  });
  await renderSearch({
    sessionId: 'session-cap',
    messages: [userMessage('live-cap', 'Live cap')],
    olderCursor: 'cursor-cap',
  });
  await openDialog();
  await flushOutlineScan();
  expect(getTranscript).toHaveBeenCalledTimes(
    MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES,
  );
  expect(
    document.querySelector('[data-managed-outline-partial]'),
  ).not.toBeNull();
});

it('clears a stale outline scan alert when host history finishes loading', async () => {
  getTranscript.mockRejectedValueOnce(new Error('offline'));
  const messages = [userMessage('live-stale', 'Still loaded turn')];
  await renderSearch({
    sessionId: 'session-stale-alert',
    messages,
    olderCursor: 'cursor-stale',
  });
  await openDialog();
  await flushOutlineScan();
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]'),
  ).not.toBeNull();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Still loaded turn'),
  ]);

  await renderSearch({
    sessionId: 'session-stale-alert',
    messages,
    olderCursor: undefined,
  });
  expect(getSearchInput()).not.toBeNull();
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]'),
  ).toBeNull();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Still loaded turn'),
  ]);
  expect(getTranscript).toHaveBeenCalledTimes(1);
});

it('preserves outline page across search toggle and shows hint instead of empty outline when no user turns exist', async () => {
  const messages = Array.from({ length: 30 }, (_, index) =>
    userMessage(`u-${index}`, `Turn message ${index + 1}`),
  );
  await renderSearch({ messages });
  await openDialog();

  await act(async () => {
    document
      .querySelector<HTMLButtonElement>('button[aria-label="next"]')!
      .click();
  });
  expect(
    document.querySelector('[data-conversation-search]')?.textContent,
  ).toContain('1–5 / 30');

  await setQuery('Turn message 30');
  expect(getOutlineList()).toBeNull();
  expect(document.querySelector('mark')?.textContent).toBe('Turn message 30');

  await setQuery('');
  expect(getOutlineList()).not.toBeNull();
  expect(
    document.querySelector('[data-conversation-search]')?.textContent,
  ).toContain('1–5 / 30');
  expect(getSearchInput()!.hasAttribute('aria-activedescendant')).toBe(false);

  // Assistant-only session shows hint and never renders an empty outline.
  await renderSearch({
    sessionId: 'session-assistant-only',
    messages: [assistantMessage('a-1', 'Only assistant reply')],
    olderCursor: undefined,
  });
  await openDialog();
  expect(getOutlineList()).toBeNull();
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('Enter a keyword to find earlier content.');

  // Empty-tail session whose older history also has zero user turns shows hint.
  getTranscript.mockReset().mockResolvedValue({
    events: [],
    olderCursor: undefined,
    lastEventId: 0,
  });
  await renderSearch({
    sessionId: 'session-no-users-in-history',
    messages: [],
    olderCursor: 'cursor-empty',
  });
  await openDialog();
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('Searching conversation history…');
  await flushOutlineScan();
  expect(getOutlineList()).toBeNull();
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('Enter a keyword to find earlier content.');
});

it('clears cached outline and state when switching sessionId or olderCursor', async () => {
  getTranscript.mockImplementation(async (sessionId, opts) => ({
    events: [
      acceptedEvent(
        sessionId,
        `${sessionId}-${opts.before}`,
        10,
        `History for ${sessionId} (${opts.before})`,
      ),
    ],
    olderCursor: undefined,
    lastEventId: 10,
  }));

  await renderSearch({
    sessionId: 'session-1',
    messages: [userMessage('s1-live', 'Session 1 live')],
    olderCursor: 'cursor-a',
  });
  await openDialog();
  await flushOutlineScan();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Session 1 live'),
    expect.stringContaining('History for session-1 (cursor-a)'),
  ]);
  expect(getTranscript).toHaveBeenCalledTimes(1);

  // Advancing olderCursor on the same session invalidates cache and rescans.
  await renderSearch({
    sessionId: 'session-1',
    messages: [userMessage('s1-live', 'Session 1 live')],
    olderCursor: 'cursor-b',
  });
  await flushOutlineScan();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Session 1 live'),
    expect.stringContaining('History for session-1 (cursor-b)'),
  ]);
  expect(getTranscript).toHaveBeenCalledTimes(2);

  // Switching to session-2 closes dialog and never leaks session-1 outline data.
  await renderSearch({
    sessionId: 'session-2',
    messages: [userMessage('s2-live', 'Session 2 live')],
    olderCursor: 'cursor-b',
  });
  expect(getSearchInput()).toBeNull();

  await openDialog();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Session 2 live'),
  ]);
  await flushOutlineScan();
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Session 2 live'),
    expect.stringContaining('History for session-2 (cursor-b)'),
  ]);
  expect(getTranscript).toHaveBeenCalledTimes(3);

  // Clearing olderCursor drops cached older turns immediately.
  await renderSearch({
    sessionId: 'session-2',
    messages: [userMessage('s2-live', 'Session 2 live')],
    olderCursor: undefined,
  });
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Session 2 live'),
  ]);

  // Changing clientId or provider invalidates the cache and rescans.
  await renderSearch({
    sessionId: 'session-2',
    clientId: 'client-1',
    provider: stableProvider,
    messages: [userMessage('s2-live', 'Session 2 live')],
    olderCursor: 'cursor-c',
  });
  await flushOutlineScan();
  expect(getTranscript).toHaveBeenCalledTimes(4);

  await renderSearch({
    sessionId: 'session-2',
    clientId: 'client-2',
    provider: stableProvider,
    messages: [userMessage('s2-live', 'Session 2 live')],
    olderCursor: 'cursor-c',
  });
  await flushOutlineScan();
  expect(getTranscript).toHaveBeenCalledTimes(5);

  const alternateGetTranscript = vi
    .fn<ManagedAgentProvider['getTranscript']>()
    .mockResolvedValue({
      events: [
        acceptedEvent('session-2', 'alt', 11, 'Alternate provider turn'),
      ],
      olderCursor: undefined,
      lastEventId: 11,
    });
  await renderSearch({
    sessionId: 'session-2',
    clientId: 'client-2',
    provider: { getTranscript: alternateGetTranscript },
    messages: [userMessage('s2-live', 'Session 2 live')],
    olderCursor: 'cursor-c',
  });
  await flushOutlineScan();
  expect(alternateGetTranscript).toHaveBeenCalledTimes(1);
  expect(getOutlineOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Session 2 live'),
    expect.stringContaining('Alternate provider turn'),
  ]);

  // Clicking a loaded turn while a background scan is in flight jumps immediately and aborts the scan.
  const pendingScan = deferred<ManagedAgentSessionTranscript>();
  let inFlightSignal: AbortSignal | undefined;
  const abortableProvider: Pick<ManagedAgentProvider, 'getTranscript'> = {
    getTranscript: vi.fn((_id, opts) => {
      inFlightSignal = opts.signal;
      return pendingScan.promise;
    }),
  };
  await renderSearch({
    sessionId: 'session-3',
    provider: abortableProvider,
    messages: [userMessage('s3-live', 'Immediate clickable turn')],
    olderCursor: 'cursor-inflight',
  });
  await openDialog();
  await flushOutlineScan();
  expect(inFlightSignal?.aborted).toBe(false);
  expect(getOutlineOptions()[0]!.disabled).toBe(false);
  await act(async () => {
    getOutlineOptions()[0]!.click();
  });
  expect(scrollToMessage).toHaveBeenCalledWith('s3-live');
  expect(getSearchInput()).toBeNull();
  expect(inFlightSignal?.aborted).toBe(true);
});
