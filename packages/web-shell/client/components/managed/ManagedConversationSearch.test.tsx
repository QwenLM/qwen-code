// @vitest-environment jsdom
import {
  act,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { MessageList, type MessageListHandle } from '../MessageList';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import {
  MANAGED_CONVERSATION_SEARCH_DEBOUNCE_MS,
  MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES,
  MANAGED_CONVERSATION_SEARCH_MAX_RESULTS,
  MANAGED_CONVERSATION_SEARCH_PAGE_LIMIT,
  ManagedConversationSearch,
} from './ManagedConversationSearch';
import { managedEventsToMessages } from './managed-session-messages';
import { useManagedEscapeCancel } from './use-managed-escape-cancel';

let root: Root | undefined;
let container: HTMLDivElement;

const scrollToMessage = vi.fn<MessageListHandle['scrollToMessage']>(() => true);
const scrollToBottom = vi.fn<MessageListHandle['scrollToBottom']>();
const getTranscript = vi.fn<ManagedAgentProvider['getTranscript']>();

function makeMessageListRef(): RefObject<MessageListHandle | null> {
  return { current: { scrollToMessage, scrollToBottom } };
}

function userMessage(id: string, content: string): Message {
  return { id, role: 'user', content };
}

function assistantMessage(id: string, content: string): Message {
  return { id, role: 'assistant', content };
}

function acceptedEvent(
  sessionId: string,
  turnId: string,
  id: number,
  text: string,
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 1000,
    type: 'accepted',
    sessionId,
    turnId,
    data: { prompt: [{ type: 'text', text }] },
  };
}

function assistantEvent(
  sessionId: string,
  turnId: string,
  id: number,
  text: string,
  itemId?: string,
): ManagedAgentSessionEvent {
  return {
    id,
    at: id * 1000,
    type: 'assistant_delta',
    sessionId,
    turnId,
    data: itemId ? { text, itemId } : { text },
    ...(itemId ? { assembledFromItem: true } : {}),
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
    provider: { getTranscript },
    clientId: 'client-1',
    messages: [
      userMessage('m-1', 'Check deployment pipeline'),
      assistantMessage('m-2', 'The Deployment pipeline passed.'),
    ],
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
  const button = getTrigger();
  expect(button).not.toBeNull();
  await act(async () => {
    button!.focus();
    button!.click();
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

async function advanceDebounce(ms = MANAGED_CONVERSATION_SEARCH_DEBOUNCE_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function getResultOptions(): HTMLButtonElement[] {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      '[data-conversation-search] [role="option"]',
    ),
  );
}

function spyScrollIntoView() {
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
  return {
    scrollIntoView,
    restore() {
      if (descriptor) {
        Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor);
      } else {
        delete (Element.prototype as { scrollIntoView?: unknown })
          .scrollIntoView;
      }
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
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

it('shows the trigger for sessions with searchable messages or older history, and hides otherwise', async () => {
  await renderSearch({ sessionId: undefined });
  expect(getTrigger()).toBeNull();

  await renderSearch({
    messages: [
      { id: 't-1', role: 'thinking', content: 'Hidden thought' },
      { id: 's-1', role: 'system', content: 'System notice' },
      { id: 'g-1', role: 'tool_group', tools: [] },
    ],
    olderCursor: undefined,
  });
  expect(getTrigger()).toBeNull();

  await renderSearch({
    messages: [],
    olderCursor: 'cursor-1',
  });
  expect(getTrigger()).not.toBeNull();
  expect(getTrigger()!.getAttribute('aria-label')).toBe(
    'Search this conversation',
  );
  expect(getTrigger()!.getAttribute('title')).toBe('Search this conversation');

  await renderSearch({
    messages: [userMessage('m-1', 'Short session')],
    olderCursor: undefined,
  });
  expect(getTrigger()).not.toBeNull();

  await renderSearch({
    active: false,
    messages: [userMessage('m-1', 'Short session')],
  });
  expect(getTrigger()).toBeNull();
});

it('searches loaded user and assistant messages, highlights snippets, and scrolls on selection', async () => {
  await renderSearch({
    messages: [
      { id: 'think-1', role: 'thinking', content: 'needle in thought' },
      {
        id: 'shell-1',
        role: 'user_shell',
        command: 'echo needle',
        output: 'needle',
        status: 'completed',
        exitCode: 0,
      },
      userMessage('u-1', 'Find the needle in user text'),
      assistantMessage('a-1', 'Second NEEDLE in assistant reply'),
    ],
  });
  await openDialog();
  await setQuery('needle');

  const options = getResultOptions();
  expect(options).toHaveLength(2);
  expect(options[0]!.textContent).toContain('You');
  expect(options[0]!.querySelector('mark')?.textContent).toBe('needle');
  expect(options[1]!.textContent).toContain('Assistant');
  expect(options[1]!.querySelector('mark')?.textContent).toBe('NEEDLE');

  await act(async () => {
    options[1]!.click();
  });

  expect(scrollToMessage).toHaveBeenCalledWith('a-1', undefined, {
    snippet: 'Second NEEDLE in assistant reply',
    matchStart: 7,
    matchEnd: 13,
  });
  expect(getSearchInput()).toBeNull();

  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  expect(document.activeElement).toBe(getTrigger());
});

it('shows no-results state and locate error when scrollToMessage fails', async () => {
  scrollToMessage.mockReturnValue(false);
  await renderSearch();
  await openDialog();
  await setQuery('nonexistent');
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('No matching messages.');

  await setQuery('pipeline');
  await act(async () => {
    getResultOptions()[0]!.click();
  });
  expect(getSearchInput()).not.toBeNull();
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]')
      ?.textContent,
  ).toContain('could not be located');
});

it('supports combobox keyboard navigation, IME guard, and Escape close with focus restoration', async () => {
  const onOpenChange = vi.fn();
  await renderSearch({ onOpenChange });
  await openDialog();
  expect(onOpenChange).toHaveBeenLastCalledWith(true);

  await setQuery('pipeline');
  const input = getSearchInput()!;
  expect(input.getAttribute('role')).toBe('combobox');
  expect(input.getAttribute('aria-expanded')).toBe('true');
  const firstId = getResultOptions()[0]!.id;
  const secondId = getResultOptions()[1]!.id;
  expect(input.getAttribute('aria-activedescendant')).toBe(firstId);

  // IME composing keydown must not move selection or trigger jump.
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowDown',
        keyCode: 229,
        bubbles: true,
      }),
    );
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        keyCode: 229,
        bubbles: true,
      }),
    );
  });
  expect(input.getAttribute('aria-activedescendant')).toBe(firstId);
  expect(scrollToMessage).not.toHaveBeenCalled();

  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
  expect(input.getAttribute('aria-activedescendant')).toBe(secondId);

  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
    );
  });
  expect(input.getAttribute('aria-activedescendant')).toBe(firstId);
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('1 / 2 results');

  // Previous / Next buttons wrap around cleanly.
  const nextBtn = document.querySelector<HTMLButtonElement>(
    '[data-conversation-search] button[aria-label="Next result"]',
  )!;
  const prevBtn = document.querySelector<HTMLButtonElement>(
    '[data-conversation-search] button[aria-label="Previous result"]',
  )!;
  await act(async () => {
    nextBtn.click();
  });
  expect(input.getAttribute('aria-activedescendant')).toBe(secondId);
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('2 / 2 results');
  await act(async () => {
    prevBtn.click();
  });
  expect(input.getAttribute('aria-activedescendant')).toBe(firstId);

  // Escape closes dialog and restores focus to trigger.
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(getSearchInput()).toBeNull();
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  expect(document.activeElement).toBe(getTrigger());

  // Reopen and press Enter to jump.
  await openDialog();
  const reopenedInput = getSearchInput()!;
  await act(async () => {
    reopenedInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
  await act(async () => {
    reopenedInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(scrollToMessage).toHaveBeenCalledWith(
    'm-2',
    undefined,
    expect.objectContaining({ snippet: 'The Deployment pipeline passed.' }),
  );
  expect(getSearchInput()).toBeNull();
});

it('prevents Escape from arming or cancelling an active turn while the search dialog is open', async () => {
  const onCancel = vi.fn();

  function EscapeHarness() {
    const pageRef = useRef<HTMLDivElement | null>(null);
    const [searchOpen, setSearchOpen] = useState(false);
    const armed = useManagedEscapeCancel({
      canCancel: true,
      blocked: searchOpen,
      sessionKey: 'store:session-1',
      pageRef,
      onCancel,
    });
    return (
      <I18nProvider language="en">
        <div ref={pageRef} data-armed={armed ? 'true' : 'false'}>
          <ManagedConversationSearch
            {...baseProps()}
            onOpenChange={setSearchOpen}
          />
        </div>
      </I18nProvider>
    );
  }

  await act(async () => {
    root!.render(<EscapeHarness />);
  });
  await openDialog();
  const input = getSearchInput()!;
  await act(async () => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  expect(getSearchInput()).toBeNull();
  expect(
    container.querySelector('[data-armed]')?.getAttribute('data-armed'),
  ).toBe('false');
  expect(onCancel).not.toHaveBeenCalled();
});

it('scrolls the active result only when the active descendant changes, not on streaming rerenders', async () => {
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
    const messages = [
      userMessage('m-1', 'alpha target'),
      assistantMessage('m-2', 'beta target'),
    ];
    await renderSearch({ messages });
    await openDialog();
    await setQuery('target');
    expect(scrollIntoView).toHaveBeenCalled();
    scrollIntoView.mockClear();

    await renderSearch({
      messages: [
        messages[0]!,
        { ...messages[1]!, content: 'beta target streaming delta' },
      ],
    });
    expect(scrollIntoView).not.toHaveBeenCalled();

    const input = getSearchInput()!;
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });
    expect(scrollIntoView).toHaveBeenCalled();
  } finally {
    if (descriptor) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor);
    } else {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  }
});

it('scrolls when refining the query changes the first result at the same index', async () => {
  const { scrollIntoView, restore } = spyScrollIntoView();
  try {
    const messages = Array.from({ length: 60 }, (_, index) =>
      assistantMessage(
        `m-${index}`,
        index % 2 === 0 ? `alpha ${index}` : `alpine ${index}`,
      ),
    );
    await renderSearch({ messages });
    await openDialog();
    await setQuery('alp');
    expect(getResultOptions()[0]?.textContent).toContain('alpha 0');
    scrollIntoView.mockClear();

    await setQuery('alpi');
    expect(getResultOptions()[0]?.textContent).toContain('alpine 1');
    expect(scrollIntoView).toHaveBeenCalled();
  } finally {
    restore();
  }
});

it('scrolls the active result with keyboard navigation inside a shadow-root portal', async () => {
  const { scrollIntoView, restore } = spyScrollIntoView();
  const host = document.createElement('div');
  document.body.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const shadowContainer = document.createElement('div');
  shadow.append(shadowContainer);
  const shadowRoot = createRoot(shadowContainer);
  try {
    const messages = Array.from({ length: 30 }, (_, index) =>
      assistantMessage(`shadow-${index}`, `alpha result ${index}`),
    );
    await act(async () => {
      shadowRoot.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={shadowContainer}>
            <ManagedConversationSearch {...baseProps()} messages={messages} />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const trigger = shadow.querySelector<HTMLButtonElement>(
      'button[data-managed-conversation-search-trigger]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });
    const input = shadow.querySelector<HTMLInputElement>(
      '[data-conversation-search] input[type="search"]',
    );
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'alpha');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const options = shadow.querySelectorAll<HTMLButtonElement>(
      '[data-conversation-search] [role="option"]',
    );
    expect(options).toHaveLength(30);
    scrollIntoView.mockClear();
    await act(async () => {
      for (let index = 0; index < 12; index++) {
        input!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
        );
      }
    });
    expect(scrollIntoView).toHaveBeenCalled();
    const selected = shadow.querySelector<HTMLElement>(
      '[data-conversation-search] [role="option"][aria-selected="true"]',
    );
    expect(selected).not.toBeNull();
    expect(document.getElementById(selected!.id)).toBeNull();
  } finally {
    await act(async () => shadowRoot.unmount());
    host.remove();
    restore();
  }
});

it('debounces older-page scans, merges multi-page transcript events in chronological order, and aborts stale scans', async () => {
  const page1 = deferred<ManagedAgentSessionTranscript>();
  const page2 = deferred<ManagedAgentSessionTranscript>();
  const signals: AbortSignal[] = [];

  getTranscript.mockImplementation((_sessionId, opts) => {
    if (opts.signal) signals.push(opts.signal);
    if (opts.before === 'cursor-1') return page1.promise;
    if (opts.before === 'cursor-2') return page2.promise;
    return Promise.resolve({ events: [], lastEventId: 0 });
  });

  await renderSearch({
    messages: [
      assistantMessage('managed:session-1:t3:30', 'Recent target hit'),
    ],
    olderCursor: 'cursor-1',
  });
  await openDialog();
  await setQuery('tar');
  await advanceDebounce(150);
  expect(getTranscript).not.toHaveBeenCalled();

  await setQuery('target');
  await advanceDebounce(249);
  expect(getTranscript).not.toHaveBeenCalled();

  await advanceDebounce(1);
  expect(getTranscript).toHaveBeenCalledTimes(1);
  expect(getTranscript).toHaveBeenCalledWith(
    'session-1',
    expect.objectContaining({
      clientId: 'client-1',
      before: 'cursor-1',
      limit: MANAGED_CONVERSATION_SEARCH_PAGE_LIMIT,
    }),
  );
  expect(
    document.querySelector('[data-conversation-search] [role="status"]')
      ?.textContent,
  ).toBe('Searching conversation history…');

  // Resolve page 1 (middle history) with a newer-than-page2 hit and a raw delta
  // that joins with page 2.
  await act(async () => {
    page1.resolve({
      events: [
        assistantEvent('session-1', 't2', 20, 'Middle target hit', 'item-2'),
        assistantEvent('session-1', 't1', 12, 'world'),
      ],
      olderCursor: 'cursor-2',
      lastEventId: 20,
      history: 'items',
    });
  });

  expect(getResultOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Middle target hit'),
    expect.stringContaining('Recent target hit'),
  ]);

  // Resolve page 2 (oldest history).
  await act(async () => {
    page2.resolve({
      events: [
        acceptedEvent('session-1', 't1', 10, 'Oldest target prompt'),
        assistantEvent('session-1', 't1', 11, 'target '),
      ],
      olderCursor: undefined,
      lastEventId: 11,
      history: 'items',
    });
  });

  const texts = getResultOptions().map((el) => el.textContent);
  expect(texts).toEqual([
    expect.stringContaining('Oldest target prompt'),
    expect.stringContaining('target world'),
    expect.stringContaining('Middle target hit'),
    expect.stringContaining('Recent target hit'),
  ]);

  // Changing query while a scan is in flight aborts the previous signal.
  const stale = deferred<ManagedAgentSessionTranscript>();
  getTranscript.mockImplementationOnce((_id, opts) => {
    if (opts.signal) signals.push(opts.signal);
    return stale.promise;
  });
  await setQuery('abort-me');
  await advanceDebounce();
  const inFlightSignal = signals.at(-1)!;
  expect(inFlightSignal.aborted).toBe(false);

  await setQuery('next');
  expect(inFlightSignal.aborted).toBe(true);
  await act(async () => {
    stale.resolve({
      events: [acceptedEvent('session-1', 't0', 1, 'abort-me late hit')],
      lastEventId: 1,
    });
  });
  expect(getResultOptions()).toHaveLength(0);
});

it('shows error + retry when older-page scan fails and recovers on retry', async () => {
  getTranscript
    .mockResolvedValueOnce({
      events: [acceptedEvent('session-1', 't2', 20, 'First page match')],
      olderCursor: 'cursor-2',
      lastEventId: 20,
    })
    .mockRejectedValueOnce(new Error('network down'))
    .mockResolvedValueOnce({
      events: [acceptedEvent('session-1', 't2', 20, 'First page match')],
      olderCursor: 'cursor-2',
      lastEventId: 20,
    })
    .mockResolvedValueOnce({
      events: [acceptedEvent('session-1', 't1', 10, 'Second page match')],
      olderCursor: undefined,
      lastEventId: 10,
    });

  await renderSearch({
    messages: [],
    olderCursor: 'cursor-1',
  });
  await openDialog();
  await setQuery('match');
  await advanceDebounce();

  expect(getResultOptions()).toHaveLength(1);
  expect(getResultOptions()[0]!.textContent).toContain('First page match');
  const alert = document.querySelector(
    '[data-conversation-search] [role="alert"]',
  );
  expect(alert?.textContent).toContain('Could not search all history');
  const retryButton = alert!.querySelector('button')!;

  await act(async () => {
    retryButton.click();
  });
  await advanceDebounce();

  expect(
    document.querySelector('[data-conversation-search] [role="alert"]'),
  ).toBeNull();
  expect(getResultOptions().map((el) => el.textContent)).toEqual([
    expect.stringContaining('Second page match'),
    expect.stringContaining('First page match'),
  ]);
});

it('bounds older-page scanning to the page cap and guards against repeated cursors', async () => {
  let pageNumber = 0;
  getTranscript.mockImplementation(async (_id, opts) => {
    pageNumber += 1;
    return {
      events: [
        acceptedEvent(
          'session-1',
          `t-${pageNumber}`,
          1000 - pageNumber,
          `Page ${pageNumber} message`,
        ),
      ],
      olderCursor: `${opts.before}-next-${pageNumber}`,
      lastEventId: 1000 - pageNumber,
    };
  });

  await renderSearch({
    messages: [],
    olderCursor: 'cursor-0',
  });
  await openDialog();
  await setQuery('nomatch');
  await advanceDebounce();

  expect(getTranscript).toHaveBeenCalledTimes(
    MANAGED_CONVERSATION_SEARCH_MAX_OLDER_PAGES,
  );
  expect(
    document.querySelector('[data-managed-search-partial]')?.textContent,
  ).toContain('Could not search all history');
  // Partial cap notice is not a failed-network alert with Retry.
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]'),
  ).toBeNull();

  // Repeated cursor stops immediately without looping.
  getTranscript.mockReset().mockResolvedValue({
    events: [acceptedEvent('session-1', 't-loop', 5, 'looping')],
    olderCursor: 'cursor-0',
    lastEventId: 5,
  });
  await setQuery('looping');
  await advanceDebounce();
  expect(getTranscript).toHaveBeenCalledTimes(1);
  expect(
    document.querySelector('[data-managed-search-partial]'),
  ).not.toBeNull();
});

it('caps displayed results at 200 and shows the limited-results notice', async () => {
  const many = Array.from(
    { length: MANAGED_CONVERSATION_SEARCH_MAX_RESULTS + 5 },
    (_, index) => userMessage(`m-${index}`, `match item ${index}`),
  );
  await renderSearch({ messages: many });
  await openDialog();
  await setQuery('match');

  expect(getResultOptions()).toHaveLength(
    MANAGED_CONVERSATION_SEARCH_MAX_RESULTS,
  );
  expect(
    document.querySelector('[data-conversation-search]')?.textContent,
  ).toContain(`Showing the first ${MANAGED_CONVERSATION_SEARCH_MAX_RESULTS}`);
});

it('loads multiple older pages sequentially via loadOlder before scrolling to an older hit', async () => {
  const page1Events = [acceptedEvent('session-1', 't2', 20, 'Middle message')];
  const page2Events = [
    acceptedEvent('session-1', 't1', 10, 'Deep historical needle'),
  ];
  const initialMessages = managedEventsToMessages(
    [acceptedEvent('session-1', 't3', 30, 'Newest message')],
    '[truncated]',
  );
  const page1Messages = managedEventsToMessages(page1Events, '[truncated]');
  const page2Messages = managedEventsToMessages(page2Events, '[truncated]');

  const loadOlderCalls: string[] = [];
  getTranscript.mockImplementation(async (_id, opts) => {
    if (opts.before === 'cursor-1') {
      return { events: page1Events, olderCursor: 'cursor-2', lastEventId: 20 };
    }
    if (opts.before === 'cursor-2') {
      return { events: page2Events, olderCursor: undefined, lastEventId: 10 };
    }
    return { events: [], lastEventId: 0 };
  });

  const pendingLoad1 = deferred<void>();
  const pendingLoad2 = deferred<void>();
  const stableProvider = { getTranscript };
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
  await setQuery('needle');
  await advanceDebounce();

  const options = getResultOptions();
  expect(options).toHaveLength(1);
  expect(options[0]!.textContent).toContain('Deep historical needle');
  expect(getTranscript).toHaveBeenCalledTimes(2);

  await act(async () => {
    options[0]!.click();
  });
  expect(loadOlderCalls).toEqual(['cursor-1']);
  expect(getResultOptions()[0]!.disabled).toBe(true);
  expect(scrollToMessage).not.toHaveBeenCalled();

  await act(async () => {
    pendingLoad1.resolve();
  });
  expect(loadOlderCalls).toEqual(['cursor-1', 'cursor-2']);
  expect(getTranscript).toHaveBeenCalledTimes(2);
  expect(scrollToMessage).not.toHaveBeenCalled();

  // Resolving the final older page sets olderCursor to undefined; locate must
  // still finish scrollToMessage and close the dialog.
  await act(async () => {
    pendingLoad2.resolve();
  });
  expect(getTranscript).toHaveBeenCalledTimes(2);
  expect(scrollToMessage).toHaveBeenCalledWith(
    'managed:session-1:t1:10',
    undefined,
    {
      snippet: 'Deep historical needle',
      matchStart: 16,
      matchEnd: 22,
    },
  );
  expect(getSearchInput()).toBeNull();
});

it('recovers from rejected loadOlder and expands collapsed turns when wired to a real MessageList', async () => {
  getTranscript.mockResolvedValue({
    events: [acceptedEvent('session-1', 't1', 10, 'Rejected load target')],
    olderCursor: undefined,
    lastEventId: 10,
  });
  const rejectingLoadOlder = vi.fn(async () => {
    throw new Error('loadOlder failed');
  });
  await renderSearch({
    messages: [userMessage('m-live', 'Live')],
    olderCursor: 'cursor-1',
    loadOlder: rejectingLoadOlder,
  });
  await openDialog();
  await setQuery('Rejected load');
  await advanceDebounce();
  await act(async () => {
    getResultOptions()[0]!.click();
  });
  expect(rejectingLoadOlder).toHaveBeenCalledTimes(1);
  expect(getResultOptions()[0]!.disabled).toBe(false);
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]')
      ?.textContent,
  ).toContain('could not be located');

  // Wire ManagedConversationSearch directly to a real MessageList containing a
  // collapsed turn (user -> intermediate assistant + tool -> final assistant).
  const turnMessages: Message[] = [
    userMessage('turn-1-user', 'Inspect service health'),
    assistantMessage(
      'turn-1-mid',
      'Intermediate hidden-clue diagnostic output',
    ),
    {
      id: 'turn-1-tool',
      role: 'tool_group',
      tools: [
        {
          callId: 'c-1',
          toolName: 'read_file',
          status: 'completed',
        },
      ],
    },
    assistantMessage('turn-1-final', 'All services healthy.'),
  ];

  function RealMessageListHost() {
    const listRef = useRef<MessageListHandle | null>(null);
    return (
      <I18nProvider language="en">
        <ManagedConversationSearch
          active
          sessionId="session-real"
          provider={{ getTranscript }}
          clientId="client-1"
          messages={turnMessages}
          truncatedLabel="[truncated]"
          messageListRef={listRef}
        />
        <MessageList ref={listRef} messages={turnMessages} />
      </I18nProvider>
    );
  }

  await act(async () => {
    root!.render(<RealMessageListHost />);
  });
  expect(container.textContent).not.toContain('hidden-clue');

  await openDialog();
  await setQuery('hidden-clue');
  const matchOptions = getResultOptions();
  expect(matchOptions).toHaveLength(1);
  await act(async () => {
    matchOptions[0]!.click();
  });
  expect(getSearchInput()).toBeNull();
  expect(container.textContent).toContain('hidden-clue');
});

it('shows locate error when loadOlder fails to advance, and cancels locate on session switch', async () => {
  getTranscript.mockResolvedValue({
    events: [acceptedEvent('session-1', 't1', 10, 'Lost older match')],
    olderCursor: undefined,
    lastEventId: 10,
  });

  // Failing / no-op loadOlder does not loop infinitely.
  const loadOlderNoop = vi.fn(async () => {});
  await renderSearch({
    messages: [userMessage('m-live', 'Live')],
    olderCursor: 'cursor-1',
    loadOlder: loadOlderNoop,
  });
  await openDialog();
  await setQuery('Lost older');
  await advanceDebounce();

  await act(async () => {
    getResultOptions()[0]!.click();
  });
  expect(loadOlderNoop).toHaveBeenCalledTimes(1);
  expect(
    document.querySelector('[data-conversation-search] [role="alert"]')
      ?.textContent,
  ).toContain('could not be located');

  // Switching session closes dialog, resets query, and cancels in-flight locate.
  const hangingLoad = deferred<void>();
  const loadOlderHanging = vi.fn(() => hangingLoad.promise);
  await renderSearch({
    sessionId: 'session-1',
    messages: [userMessage('m-live', 'Live')],
    olderCursor: 'cursor-1',
    loadOlder: loadOlderHanging,
  });
  await setQuery('Lost older');
  await advanceDebounce();
  await act(async () => {
    getResultOptions()[0]!.click();
  });
  expect(loadOlderHanging).toHaveBeenCalledTimes(1);

  await renderSearch({
    sessionId: 'session-2',
    messages: [userMessage('m-2', 'Other session')],
    olderCursor: undefined,
    loadOlder: loadOlderHanging,
  });
  expect(getSearchInput()).toBeNull();
  await act(async () => {
    hangingLoad.resolve();
  });
  expect(scrollToMessage).not.toHaveBeenCalled();

  // Reopening on session-2 starts with a cleared query.
  await openDialog();
  expect(getSearchInput()!.value).toBe('');
});
