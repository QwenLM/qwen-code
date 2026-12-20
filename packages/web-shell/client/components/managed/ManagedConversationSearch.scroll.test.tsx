// @vitest-environment jsdom
import { act, type ComponentProps, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import type { MessageListHandle } from '../MessageList';
import { ManagedConversationSearch } from './ManagedConversationSearch';

let root: Root | undefined;
let container: HTMLDivElement;

function baseProps(): ComponentProps<typeof ManagedConversationSearch> {
  return {
    active: true,
    sessionId: 'session-1',
    provider: {
      getTranscript: async () => ({ events: [], lastEventId: 0 }),
    },
    clientId: 'client-1',
    messages: [],
    truncatedLabel: '[truncated]',
    messageListRef: {
      current: {
        scrollToMessage: () => true,
        scrollToBottom: () => {},
      },
    } satisfies RefObject<MessageListHandle | null>,
  };
}

function assistantMessage(id: string, content: string): Message {
  return { id, role: 'assistant', content };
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

async function renderSearch(messages: readonly Message[]) {
  await act(async () => {
    root!.render(
      <I18nProvider language="en">
        <ManagedConversationSearch {...baseProps()} messages={messages} />
      </I18nProvider>,
    );
  });
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[data-managed-conversation-search-trigger]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => {
    trigger!.click();
  });
}

async function setQuery(value: string) {
  const input = document.querySelector<HTMLInputElement>(
    '[data-conversation-search] input[type="search"]',
  );
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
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
    await renderSearch(messages);
    await setQuery('alp');
    const options = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-conversation-search] [role="option"]',
        ),
      );
    expect(options()[0]?.textContent).toContain('alpha 0');
    scrollIntoView.mockClear();

    await setQuery('alpi');
    expect(options()[0]?.textContent).toContain('alpine 1');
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
