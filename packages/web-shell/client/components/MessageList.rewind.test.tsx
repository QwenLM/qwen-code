// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';

vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { MessageList } = await import('./MessageList');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

const REWIND_LABEL = 'Rewind to before this message';

function mount(messages: Message[], rewindable = new Set(['prompt'])) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const onRewindToUserMessage = vi.fn();
  const render = (isResponding: boolean, frozenViewport = false) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="interactive">
            <MessageList
              messages={messages}
              pendingApproval={null}
              isResponding={isResponding}
              frozenViewport={frozenViewport}
              onRewindToUserMessage={onRewindToUserMessage}
              canRewindToUserMessage={(id) => rewindable.has(id)}
            />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });
  };
  const rewindButtons = () =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        `button[aria-label="${REWIND_LABEL}"]`,
      ),
    );
  return { render, rewindButtons, onRewindToUserMessage };
}

const answer: Message = { id: 'answer', role: 'assistant', content: 'Answer' };

describe('MessageList rewind-to-here button', () => {
  it('opens the rewind for the user message it sits under', () => {
    const { render, rewindButtons, onRewindToUserMessage } = mount([
      { id: 'prompt', role: 'user', content: 'Question', promptId: 'daemon-1' },
      answer,
    ]);
    render(false);

    expect(rewindButtons()).toHaveLength(1);
    act(() => rewindButtons()[0]!.click());
    expect(onRewindToUserMessage).toHaveBeenCalledWith('prompt');
  });

  it('also sits under a timestamped user message, as daemon messages are', () => {
    const { render, rewindButtons, onRewindToUserMessage } = mount([
      {
        id: 'prompt',
        role: 'user',
        content: 'Question',
        promptId: 'daemon-1',
        timestamp: Date.UTC(2026, 11, 13, 8, 30),
      },
      answer,
    ]);
    render(false);

    expect(rewindButtons()).toHaveLength(1);
    act(() => rewindButtons()[0]!.click());
    expect(onRewindToUserMessage).toHaveBeenCalledWith('prompt');
  });

  it('is hidden while a reply is streaming and returns once idle', () => {
    const { render, rewindButtons } = mount([
      { id: 'prompt', role: 'user', content: 'Question', promptId: 'daemon-1' },
      answer,
    ]);
    render(true);
    expect(rewindButtons()).toHaveLength(0);

    render(false);
    expect(rewindButtons()).toHaveLength(1);
  });

  it('is hidden on a user message that does not resolve to a rewind target', () => {
    const { render, rewindButtons } = mount(
      [{ id: 'prompt', role: 'user', content: 'Question' }, answer],
      new Set(),
    );
    render(false);
    expect(rewindButtons()).toHaveLength(0);
  });

  it('is hidden in a frozen historical viewport', () => {
    const { render, rewindButtons } = mount([
      { id: 'prompt', role: 'user', content: 'Question', promptId: 'daemon-1' },
      answer,
    ]);
    render(false, true);
    expect(rewindButtons()).toHaveLength(0);
  });
});
